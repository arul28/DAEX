import { readGithubUser, readPublicGithubUser, type GithubUser, type PublicGithubUserFailure } from "../githubApp/oauth";
import { githubAppRuntime, serveToken, type GithubAppEnv } from "../githubApp/grants";
import { captureCloudFreePlan, captureCloudSafety, type CloudFreePlanStep, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_FREE_GITHUB_MIN_AGE_DAYS,
  cloudFreeGithubSentence,
  formatCloudFreeGithubDay,
  type CloudFreeModelsLock,
  type CloudFreePlanGithub,
  type CloudFreePlanGithubState,
} from "./contract";
import { lookupClerkUser, type ClerkGithubAccount } from "./email";
import { CLOUD_PLANS, FREE_INCLUDED_MILLI } from "./plans";
import { readCloudSettings } from "./settings";
import { isSignupBurstAccount } from "./abuseSignals";
import { isCloudBlocked, sendOwnerAlert } from "./blocks";
import { PAID_RULES_SQL, accountRules, isProduction, loadAccount, logCloud, reportCloudFailure, shownRulesOf, type AccountRow, type CloudEnv } from "./store";

/**
 * The GitHub rules of the free plan (README, "Referrals and the free plan"),
 * beside one free plan per computer (`freePlan.ts`):
 *
 * - While admission is open, missing and young GitHub accounts get Free
 *   with smaller limits. Only an old enough account can be claimed. Closing
 *   admission leaves previously admitted accounts' credits in place.
 * - One free plan per GitHub account. `cloud_free_github_claims` has both
 *   keys unique, like the computer claims: a GitHub account gives its free
 *   plan to one ADE account, and an ADE account claims one GitHub account, so
 *   connecting another GitHub account later changes nothing (the first stays
 *   claimed, the second stays free for someone else).
 * - A card saved with no charge (`billing.ts` `createFreeUnlockUrl`)
 *   raises limits without a GitHub claim. It also lifts a young account's
 *   hold when admission is closed. A prior subscription counts as a card.
 *
 * While a rule fails, the account's `free_github_hold` names it and the free
 * plan's hours are 0 (paid plans, earned hours and extra hours are untouched),
 * exactly as `free_refused_at` does for a shared computer. The hold is
 * settled on the account read, the referral read, and each create, copy, wake
 * and launch; the GitHub identity is the server's own (the grant), so a read
 * may claim too. When it clears, the free hours come back for this period.
 *
 * Edge cases:
 * - GitHub's `created_at` is read once and stored (`github_account_ages`):
 *   at the GitHub sign-in when `GET /user` names it, else at the first settle
 *   with the account's own token (or via `GET /user/{id}` for a Clerk-verified
 *   `oauth_github` external account when no GitHub App grant exists yet). A
 *   failed read is tried again with a short initial retry (15 s, then 30 s)
 *   before backing off (5 minutes, doubling, at most 6 hours), and the account
 *   waits as `github_checking` meanwhile: never refused forever, never granted
 *   forever. The cron settles waiting accounts too (`retryGithubChecks`), so
 *   one whose person went away doesn't wait for their next visit.
 * - GitHub hands out user ids in order, so a Clerk-verified id at or below the
 *   id of a stored account that is old enough is old enough itself
 *   (`githubIdProvenOldEnough`): no GitHub call, which the Worker's shared
 *   egress addresses often get refused.
 * - A deleted or revoked GitHub account turns the grant `needs_reauth`: with
 *   no stored age that is `no_github` ("connect GitHub again"); an account
 *   that already claimed keeps its claim and its hours.
 * - Accounts that used ADE Cloud before these rules shipped are exempt
 *   (migration 0035 `free_github_exempt`); they still claim their GitHub
 *   account when they connect one, so it can't feed a new free plan.
 * - Two ADE accounts claiming one GitHub account at once settle to one claim
 *   (the primary key); the loser is held as `github_used`.
 * - A card removed, or a dispute, after an unlock changes nothing: the unlock
 *   stays (the GitHub claim still limits it to one free plan).
 * - A GitHub account the owner blocked (`cloud_blocks`) gets no free plan on
 *   any ADE account: held as `github_used`, and the owner is alerted once.
 * - Without the GitHub App configured (development, tests) nobody can connect
 *   GitHub, so the rules are off. In production that is reported and the
 *   rules fail closed: a hold stays, and a new free account waits as
 *   `github_checking`; one that claimed or is exempt keeps its hours. A settle
 *   that throws in production does the same.
 */

const DAY_MS = 24 * 60 * 60_000;
export const CLOUD_FREE_GITHUB_MIN_AGE_MS = CLOUD_FREE_GITHUB_MIN_AGE_DAYS * DAY_MS;
/** Initial fast retries (15 s, 30 s) before exponential backoff (5 m doubling, at most 6 h). */
const AGE_RETRY_INITIAL_MS = [15_000, 30_000] as const;
const AGE_RETRY_MIN_MS = 5 * 60_000;
const AGE_RETRY_MAX_MS = 6 * 60 * 60_000;

function ageRetryWaitMs(failures: number): number {
  const initial = AGE_RETRY_INITIAL_MS[failures - 1];
  if (initial != null) return initial;
  return Math.min(AGE_RETRY_MAX_MS, AGE_RETRY_MIN_MS * 2 ** (failures - AGE_RETRY_INITIAL_MS.length - 1));
}

export type FreeGithubHold = "no_github" | "github_too_new" | "github_used" | "github_checking";
const HOLDS = new Set<string>(["no_github", "github_too_new", "github_used", "github_checking"]);

const freeRulesSql = () => `not ${PAID_RULES_SQL}`;

type Ctx = { now: number; waitUntil: CloudWaitUntil };

/** Stores a GitHub account's creation time; it never changes, so the first one stays. */
export async function recordGithubAccountCreated(db: D1Database, user: GithubUser, now: number): Promise<void> {
  if (user.createdAt == null) return;
  await db.prepare(`
    insert into github_account_ages (github_user_id, github_created_at, checked_at, next_check_at, failures) values (?, ?, ?, null, 0)
    on conflict (github_user_id) do update set github_created_at = coalesce(github_account_ages.github_created_at, excluded.github_created_at),
      checked_at = excluded.checked_at, next_check_at = null, failures = 0
  `).bind(user.id, user.createdAt, now).run();
}

type Facts = {
  own: number | null;
  github_user_id: number | null;
  github_login: string | null;
  grant_state: string | null;
  holder: string | null;
  github_created_at: number | null;
  next_check_at: number | null;
  failures: number | null;
  /** The GitHub account the owner blocked (`cloud_blocks`): the connected one or the one this account's free plan claimed. */
  blocked_github_id: number | null;
};

async function readFacts(env: CloudEnv, userId: string): Promise<Facts> {
  const row = await env.DB.prepare(`
    select
      (select github_user_id from cloud_free_github_claims where user_id = ?) as own,
      g.github_user_id, g.github_login, g.state as grant_state,
      (select user_id from cloud_free_github_claims where github_user_id = g.github_user_id) as holder,
      a.github_created_at, a.next_check_at, a.failures,
      (select b.github_user_id from cloud_blocks b
        where b.github_user_id in (g.github_user_id, (select github_user_id from cloud_free_github_claims where user_id = ?)) limit 1) as blocked_github_id
    from (select 1) one
    left join github_app_grants g on g.user_id = ?
    left join github_account_ages a on a.github_user_id = g.github_user_id
  `).bind(userId, userId, userId).first<Facts>();
  return row ?? { own: null, github_user_id: null, github_login: null, grant_state: null, holder: null, github_created_at: null, next_check_at: null, failures: null, blocked_github_id: null };
}

let notConfiguredReported = false;

/**
 * Whether the rules apply here: `on` where people can connect GitHub (the
 * GitHub App is configured), `off` outside production without it
 * (development, tests), and `broken` in production when the GitHub App can't
 * be read: the rules still hold there, nothing is granted until it works.
 */
async function rulesOn(env: CloudEnv): Promise<"on" | "off" | "broken"> {
  let failure: string | null = null;
  const runtime = await githubAppRuntime(env as unknown as GithubAppEnv).catch((error: unknown) => {
    failure = error instanceof Error ? error.message : "unknown";
    return null;
  });
  if (runtime) return "on";
  if (!isProduction(env)) return "off";
  if (!notConfiguredReported) {
    notConfiguredReported = true;
    reportCloudFailure("cloud.free_plan.github_not_configured", { message: failure ?? "not_configured" }, "cloud-free-plan");
  }
  return "broken";
}

/** Statement checking whether the account has claimed a GitHub account for its free plan (`hasClaim` and batched callers). */
export function githubClaimStatement(env: CloudEnv, userId: string): D1PreparedStatement {
  return env.DB.prepare("select 1 as one from cloud_free_github_claims where user_id = ?").bind(userId);
}

/** Whether the account has claimed a GitHub account for its free plan. */
async function hasClaim(env: CloudEnv, userId: string): Promise<boolean> {
  return (await githubClaimStatement(env, userId).first<{ one: number }>()) != null;
}

/**
 * The rules couldn't be settled in production: an account that already
 * claimed or is exempt keeps its hours; any other keeps its hold, or is held
 * as `github_checking` (its first free hours wait until the check works).
 */
async function holdUnsettled(env: CloudEnv, account: AccountRow, ctx: Ctx): Promise<boolean> {
  if (account.free_github_exempt === 1 || account.unverified_admitted_at != null || account.free_github_hold != null) return false;
  if (await hasClaim(env, account.user_id)) return false;
  return applyHold(env, account, "github_checking", ctx);
}

/** Whether the account's GitHub grant still gives a token: `unknown` when GitHub couldn't be asked. */
async function githubConnected(env: CloudEnv, userId: string, now: number): Promise<"live" | "disconnected" | "unknown"> {
  try {
    const runtime = await githubAppRuntime(env as unknown as GithubAppEnv);
    if (!runtime) return "unknown";
    const outcome = await serveToken(runtime, userId, { rejectedSha256: null }, now);
    if (outcome.kind === "token") return "live";
    if (outcome.kind === "not_connected" || outcome.kind === "needs_reauth") return "disconnected";
    return "unknown";
  } catch (error) {
    logCloud("cloud.free_plan.github_connected_check_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    return "unknown";
  }
}

type GithubIdFacts = {
  holder: string | null;
  github_created_at: number | null;
  next_check_at: number | null;
  failures: number | null;
  blocked_github_id: number | null;
};

async function readGithubIdFacts(db: D1Database, githubUserId: number): Promise<GithubIdFacts> {
  const row = await db.prepare(`
    select
      (select user_id from cloud_free_github_claims where github_user_id = ?) as holder,
      a.github_created_at, a.next_check_at, a.failures,
      (select b.github_user_id from cloud_blocks b where b.github_user_id = ? limit 1) as blocked_github_id
    from (select 1) one
    left join github_account_ages a on a.github_user_id = ?
  `).bind(githubUserId, githubUserId, githubUserId).first<GithubIdFacts>();
  return row ?? { holder: null, github_created_at: null, next_check_at: null, failures: null, blocked_github_id: null };
}

/**
 * Whether stored ages alone prove this GitHub account is old enough. GitHub
 * gives user ids out in order, so an account whose id is at or below that of
 * one made before the cutoff was made before it too. Only ages GitHub itself
 * answered are stored (`recordGithubAccountCreated`), and this writes none: an
 * inferred age is never a reference for the next one.
 *
 * Says no, so GitHub is asked, when no stored account proves it, or when the
 * stored ages contradict the order around this id (a lower id made after the
 * cutoff): one odd row must not open the rule for every id below it.
 *
 * It proves the age alone. GitHub is not asked whether the account still
 * exists: Clerk's verified sign-in stands for that, so an account deleted or
 * hidden at GitHub since then passes. It still frees one DAEX account only.
 */
async function githubIdProvenOldEnough(db: D1Database, githubUserId: number, now: number): Promise<boolean> {
  const cutoff = now - CLOUD_FREE_GITHUB_MIN_AGE_MS;
  // `+` picks each read's index, so both stay short: the ids from this one up, then the accounts made since the cutoff.
  const row = await db.prepare(`
    select case when exists (select 1 from github_account_ages where github_user_id >= ?1 and +github_created_at <= ?2)
      then not exists (select 1 from github_account_ages where +github_user_id <= ?1 and github_created_at > ?2) else 0 end as proven
  `).bind(githubUserId, cutoff).first<{ proven: number }>();
  return row?.proven === 1;
}

type ClerkGithubResolution =
  | { kind: "found"; github: ClerkGithubAccount }
  | { kind: "none" }
  | { kind: "unavailable" };

const CLERK_FOUND_TTL_MS = 30_000;
const CLERK_NONE_TTL_MS = 15_000;
const CLERK_CACHE_MAX_ENTRIES = 500;

type ClerkCacheEntry = {
  result: Exclude<ClerkGithubResolution, { kind: "unavailable" }>;
  expiresAt: number;
};

/** Reuses one Clerk lookup across `settle`, `freePlanGithubOf`, and `freeModelsLockOf` in the same request. */
const requestClerkGithubCache = new WeakMap<AccountRow, ClerkGithubResolution>();
/** Short per-isolate refresh window scoped to each D1 handle so repeated polls on held accounts don't hammer Clerk. */
const isolateClerkGithubCache = new WeakMap<D1Database, Map<string, ClerkCacheEntry>>();

function clerkCacheFor(db: D1Database): Map<string, ClerkCacheEntry> {
  let cache = isolateClerkGithubCache.get(db);
  if (!cache) {
    cache = new Map();
    isolateClerkGithubCache.set(db, cache);
  }
  return cache;
}

/**
 * Checks Clerk's Backend API for a verified `oauth_github` external account
 * when this account has no active GitHub App grant yet. Never reads or stores
 * Clerk's OAuth token. Reuses the result within the same request and across a
 * short refresh window for accounts that remain on hold.
 */
async function resolveClerkGithub(
  env: CloudEnv,
  account: AccountRow,
  now: number,
  reportFailures: boolean,
): Promise<ClerkGithubResolution> {
  const fromRequest = requestClerkGithubCache.get(account);
  if (fromRequest) return fromRequest;

  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return { kind: "none" };

  const cache = clerkCacheFor(env.DB);
  const cacheKey = account.user_id;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    requestClerkGithubCache.set(account, cached.result);
    return cached.result;
  }

  let resolution: ClerkGithubResolution;
  try {
    const lookup = await lookupClerkUser(env, account.user_id);
    if (lookup.kind === "found") {
      resolution = lookup.user.githubAccount ? { kind: "found", github: lookup.user.githubAccount } : { kind: "none" };
    } else if (lookup.kind === "not_configured" || lookup.kind === "missing") {
      resolution = { kind: "none" };
    } else {
      if (reportFailures) {
        reportCloudFailure("cloud.free_plan.clerk_lookup_failed", { userId: account.user_id, reason: "unavailable" }, "cloud-free-plan");
      }
      resolution = { kind: "unavailable" };
    }
  } catch (error) {
    if (reportFailures) {
      reportCloudFailure(
        "cloud.free_plan.clerk_lookup_failed",
        { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" },
        "cloud-free-plan",
      );
    }
    resolution = { kind: "unavailable" };
  }

  requestClerkGithubCache.set(account, resolution);
  if (resolution.kind !== "unavailable") {
    if (cache.size >= CLERK_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(cacheKey, {
      result: resolution,
      expiresAt: now + (resolution.kind === "found" ? CLERK_FOUND_TTL_MS : CLERK_NONE_TTL_MS),
    });
  }
  return resolution;
}

async function recordGithubAgeFailure(
  env: CloudEnv,
  userId: string,
  githubUserId: number,
  previousFailures: number | null,
  failure: string,
  now: number,
  answer?: Pick<PublicGithubUserFailure, "code" | "status" | "rateLimitRemaining">,
): Promise<void> {
  const failures = (previousFailures ?? 0) + 1;
  const wait = ageRetryWaitMs(failures);
  await env.DB.prepare(`
    insert into github_account_ages (github_user_id, github_created_at, checked_at, next_check_at, failures) values (?, null, ?, ?, ?)
    on conflict (github_user_id) do update set checked_at = excluded.checked_at, next_check_at = excluded.next_check_at, failures = excluded.failures
    where github_account_ages.github_created_at is null
  `).bind(githubUserId, now, now + wait, failures).run();
  // `code` is the Sentry tag that tells a rate limit from a timeout or a 5xx.
  reportCloudFailure(
    "cloud.free_plan.github_age_failed",
    { userId, failure, failures, code: answer?.code ?? failure },
    "cloud-free-plan",
    answer ? { status: answer.status, rateLimitRemaining: answer.rateLimitRemaining } : undefined,
  );
}

/**
 * Reads the GitHub account's creation time with the account's own token when
 * it isn't stored yet and a try is due. `null` when still unknown;
 * `"disconnected"` when the grant can't give a token (revoked, deleted).
 */
async function fetchGithubAge(env: CloudEnv, userId: string, facts: Facts, now: number): Promise<number | null | "disconnected"> {
  if (facts.github_user_id == null) return null;
  if (facts.next_check_at != null && facts.next_check_at > now) return null;
  const runtime = await githubAppRuntime(env as unknown as GithubAppEnv);
  if (!runtime) return null;
  const outcome = await serveToken(runtime, userId, { rejectedSha256: null }, now);
  if (outcome.kind === "not_connected" || outcome.kind === "needs_reauth") return "disconnected";
  let failure: string;
  if (outcome.kind === "token") {
    const read = await readGithubUser(runtime.config, outcome.token.accessToken);
    if (read.ok && read.user.id === facts.github_user_id && read.user.createdAt != null) {
      await recordGithubAccountCreated(env.DB, read.user, now);
      logCloud("cloud.free_plan.github_age_read", { userId });
      return read.user.createdAt;
    }
    if (read.ok && read.user.id !== facts.github_user_id) failure = "other_user";
    else failure = read.ok ? "no_created_at" : read.kind;
    if (!read.ok && read.kind === "invalid_token") return "disconnected";
  } else {
    failure = outcome.kind;
  }
  await recordGithubAgeFailure(env, userId, facts.github_user_id, facts.failures, failure, now);
  return null;
}

/**
 * Reads a Clerk-verified GitHub account's public profile (`GET /user/{id}`) to
 * verify its numeric id and persist `created_at` when no GitHub App grant token
 * exists yet. Never uses a Clerk OAuth token.
 *
 * On a 404 (deleted account, or an Enterprise Managed User whose profile is
 * hidden from unauthenticated lookups), records retry backoff so repeated
 * account reads don't hammer GitHub and returns `"not_found"` to apply
 * the same admission rules as a missing GitHub account.
 */
async function fetchPublicGithubAge(
  env: CloudEnv,
  account: AccountRow,
  githubUserId: number,
  nextCheckAt: number | null,
  previousFailures: number | null,
  now: number,
): Promise<number | null | "not_found"> {
  if (nextCheckAt != null && nextCheckAt > now) {
    // A 404 leaves either a missing-profile hold or an admission. A failed
    // check leaves github_checking, which still waits for its own retry.
    return account.free_github_hold === "no_github" || (account.free_github_hold == null && account.unverified_admitted_at != null)
      ? "not_found" : null;
  }
  const runtime = await githubAppRuntime(env as unknown as GithubAppEnv);
  if (!runtime) return null;
  const userId = account.user_id;
  const read = await readPublicGithubUser(runtime.config, githubUserId);
  if (read.ok && read.user.createdAt != null) {
    await recordGithubAccountCreated(env.DB, read.user, now);
    logCloud("cloud.free_plan.github_age_read", { userId, source: "clerk_public" });
    return read.user.createdAt;
  }
  await recordGithubAgeFailure(env, userId, githubUserId, previousFailures, read.ok ? "no_created_at" : read.kind, now, read.ok ? undefined : read);
  return !read.ok && read.kind === "not_found" ? "not_found" : null;
}

const STEP_OF: Record<FreeGithubHold, CloudFreePlanStep> = {
  no_github: "github_missing",
  github_too_new: "github_too_new",
  github_used: "github_used",
  github_checking: "github_check_failed",
};

/** Moves the hold to `next` (and the free hours with it), once; logs and counts the change. Returns true when `cloud_accounts` changed. */
async function applyHold(env: CloudEnv, account: AccountRow, next: FreeGithubHold | null, { now, waitUntil }: Ctx): Promise<boolean> {
  if ((account.free_github_hold ?? null) === next) return false;
  const result = next
    ? await env.DB.prepare(`
      update cloud_accounts set free_github_hold = ?, included_milli = case when ${freeRulesSql()} then 0 else included_milli end, updated_at = ?
      where user_id = ? and free_github_hold is not ?
    `).bind(next, now, account.user_id, next).run()
    : await env.DB.prepare(`
      update cloud_accounts set free_github_hold = null,
        included_milli = case when ${freeRulesSql()} and free_refused_at is null then ? else included_milli end,
        warned_zero_at = null, hours_restored_at = case when warned_zero_at is not null then ? else hours_restored_at end, updated_at = ?
      where user_id = ? and free_github_hold is not null
    `).bind(FREE_INCLUDED_MILLI, now, now, account.user_id).run();
  if ((result.meta.changes ?? 0) !== 1) {
    const previousHold = account.free_github_hold ?? null;
    const fresh = await env.DB.prepare("select free_github_hold, included_milli from cloud_accounts where user_id = ?")
      .bind(account.user_id).first<{ free_github_hold: string | null; included_milli: number }>();
    if (fresh) {
      account.free_github_hold = fresh.free_github_hold;
      account.included_milli = fresh.included_milli;
      return fresh.free_github_hold !== previousHold;
    }
    return false;
  }
  account.free_github_hold = next;
  logCloud(next ? "cloud.free_plan.github_held" : "cloud.free_plan.github_released", { userId: account.user_id, hold: next });
  captureCloudFreePlan(env, waitUntil, account.user_id, next ? STEP_OF[next] : "github_released", null, now);
  return true;
}

/** Claims the account's GitHub account for its free plan. True when this account holds it after. */
async function claimGithub(env: CloudEnv, account: AccountRow, githubUserId: number, ctx: Ctx): Promise<boolean> {
  const inserted = await env.DB.prepare(`
    insert into cloud_free_github_claims (github_user_id, user_id, claimed_at) values (?, ?, ?)
    on conflict do nothing
  `).bind(githubUserId, account.user_id, ctx.now).run();
  const holder = await env.DB.prepare("select user_id from cloud_free_github_claims where github_user_id = ?").bind(githubUserId).first<{ user_id: string }>();
  const won = holder?.user_id === account.user_id;
  if (won) {
    settledCardOffer.set(account, false);
    await env.DB.prepare("delete from cloud_signup_burst_holds where user_id = ?").bind(account.user_id).run();
  }
  if (won && (inserted.meta.changes ?? 0) === 1) {
    logCloud("cloud.free_plan.github_claimed", { userId: account.user_id });
    captureCloudFreePlan(env, ctx.waitUntil, account.user_id, "github_claimed", null, ctx.now);
  }
  return won;
}

/**
 * Settles the GitHub rules for an account (see the top of this file). Runs
 * after the computer's settle and before the request's own hours check.
 * Never throws: a failure is reported and the request goes on, in production
 * with a new free account's hours held (`holdUnsettled`).
 */
export async function settleFreePlanGithub(env: CloudEnv, account: AccountRow, ctx: Ctx): Promise<boolean> {
  try {
    return await settle(env, account, ctx);
  } catch (error) {
    reportCloudFailure("cloud.free_plan.github_settle_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" }, "cloud-free-plan");
    // In production a failed settle grants nothing: a free account with no claim and no exemption waits on hold.
    if (!isProduction(env) || accountRules(account) !== "free") return false;
    try {
      return await holdUnsettled(env, account, ctx);
    } catch (holdError) {
      reportCloudFailure("cloud.free_plan.github_hold_failed", { userId: account.user_id, message: holdError instanceof Error ? holdError.message : "unknown" }, "cloud-free-plan");
      return false;
    }
  }
}

async function handleBlockedGithub(
  env: CloudEnv,
  account: AccountRow,
  blockedGithubId: number,
  ctx: Ctx,
): Promise<boolean> {
  // A GitHub account the owner blocked gets no free plan on any ADE account. The hold reads like a used
  // GitHub account (the person isn't told about the block); the owner is alerted once per account.
  const changed = await applyHold(env, account, "github_used", ctx);
  await sendOwnerAlert(env, {
    key: `blocked_github:${account.user_id}:${blockedGithubId}`,
    kind: "blocked_github_returned",
    userId: account.user_id,
    subject: "DAEX Cloud: a blocked GitHub account came back",
    reason: `A GitHub account on the block list is connected to DAEX account ${account.user_id}. Its free plan was refused. Paid plans still work unless you block the account.`,
    counts: { "GitHub id": blockedGithubId },
    step: "blocked_returned",
    abuse: true,
  }, ctx.now, ctx.waitUntil);
  return changed;
}

/** On the free plan with neither a card nor the owner's exemption: only a GitHub claim verifies it. */
const verifiedByClaimOnly = (account: AccountRow): boolean =>
  accountRules(account) === "free" && !cardOnFile(account) && account.free_github_exempt === 0;

/** Evaluates `isUnverifiedFreeAccount` using a pre-fetched `cloud_free_github_claims` lookup. */
export function isUnverifiedFreeWithClaim(account: AccountRow, claimed: boolean): boolean {
  return verifiedByClaimOnly(account) && !claimed;
}

/**
 * Also true for a deleted account whose GitHub claim is under its hash by then. Every caller refuses or limits by it, so
 * its sign-in token gets no more than an unverified account does while it still works.
 */
export async function isUnverifiedFreeAccount(env: CloudEnv, account: AccountRow): Promise<boolean> {
  return verifiedByClaimOnly(account) && !await hasClaim(env, account.user_id);
}

/**
 * {@link isUnverifiedFreeAccount} for a job that asks it of many accounts: the claims of all of them are read
 * once, when the first account needs one. The account row still comes with each question, as a period roll changes it.
 */
export function unverifiedFreeAccountCheck(env: CloudEnv, userIds: readonly string[]): (account: AccountRow) => Promise<boolean> {
  let claims: Promise<Set<string>> | null = null;
  const readClaims = async (): Promise<Set<string>> => {
    const rows = await env.DB.prepare("select user_id from cloud_free_github_claims where user_id in (select value from json_each(?))")
      .bind(JSON.stringify(userIds)).all<{ user_id: string }>();
    return new Set((rows.results ?? []).map((row) => row.user_id));
  };
  return async (account) => verifiedByClaimOnly(account) && !(await (claims ??= readClaims())).has(account.user_id);
}

/** Reuse the settle's answer for the dashboard only. Billing always checks fresh. */
const settledCardOffer = new WeakMap<AccountRow, boolean>();

/** Free with a real hold or smaller limits. A pending GitHub check settles on its own. */
export async function canUnlockFreeWithCard(env: CloudEnv, account: AccountRow): Promise<boolean> {
  return account.free_github_hold !== "github_checking" && await isUnverifiedFreeAccount(env, account)
    && !await isCloudBlocked(env, account.user_id);
}

async function withoutGithub(env: CloudEnv, account: AccountRow, ctx: Ctx, hold: "no_github" | "github_too_new" = "no_github"): Promise<boolean> {
  if (account.free_github_exempt === 1) return applyHold(env, account, null, ctx);
  // Disconnecting a used GitHub account clears nothing; an unused young one in its place follows the rules below.
  if (hold === "no_github" && account.free_github_hold === "github_used") return false;
  const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
  const burst = !cardOnFile(account) && await isSignupBurstAccount(env, account.user_id);
  if (account.free_refused_at == null && gateOpen && !burst
      && !await isCloudBlocked(env, account.user_id)) {
    settledCardOffer.set(account, verifiedByClaimOnly(account));
    if (account.unverified_admitted_at == null) {
      const admitted = await env.DB.prepare("update cloud_accounts set unverified_admitted_at = ? where user_id = ? and unverified_admitted_at is null")
        .bind(ctx.now, account.user_id).run();
      account.unverified_admitted_at = ctx.now;
      if ((admitted.meta.changes ?? 0) === 1) {
        captureCloudSafety(env, ctx.waitUntil, account.user_id, "free_github_gate_admitted", account.user_id, ctx.now);
      }
    }
    return applyHold(env, account, null, ctx);
  }
  // A card lifts the age hold even with admission closed, without claiming a young identity.
  if (hold === "github_too_new" && cardOnFile(account)) return applyHold(env, account, null, ctx);
  // Closing admission cannot zero a running computer's hours. Burst-flagged accounts are stripped immediately.
  if (!burst && account.unverified_admitted_at != null && account.free_github_hold == null) return false;
  if (burst && account.unverified_admitted_at != null) {
    await env.DB.prepare("update cloud_accounts set unverified_admitted_at = null where user_id = ?").bind(account.user_id).run();
    account.unverified_admitted_at = null;
  }
  return applyHold(env, account, hold, ctx);
}

async function settle(env: CloudEnv, account: AccountRow, ctx: Ctx): Promise<boolean> {
  // Paid accounts use no free hours: nothing to claim or hold. A hold left from the free plan stays until it is settled there.
  if (accountRules(account) !== "free") return false;
  const rules = await rulesOn(env);
  if (rules === "off") {
    if (account.free_github_hold === "github_used") return false;
    if ((await readCloudSettings(env)).free_github_gate === "open") {
      const facts = await readFacts(env, account.user_id);
      if (facts.blocked_github_id != null) return handleBlockedGithub(env, account, facts.blocked_github_id, ctx);
      if (!facts.own && !facts.github_user_id) return withoutGithub(env, account, ctx);
    }
    // Turned off (no GitHub App outside production): a hold from before gives its hours back.
    if (account.free_github_hold != null) return applyHold(env, account, null, ctx);
    return false;
  }
  // In production without a working GitHub App, nothing is granted or released.
  if (rules === "broken") return holdUnsettled(env, account, ctx);
  const facts = await readFacts(env, account.user_id);
  if (facts.blocked_github_id != null) return handleBlockedGithub(env, account, facts.blocked_github_id, ctx);
  if (facts.own != null) {
    settledCardOffer.set(account, false);
    return applyHold(env, account, null, ctx);
  }
  // Exempt accounts still claim old enough identities, but keep their credits
  // if a claim isn't possible. An explicit block above or below still wins.
  const exempt = account.free_github_exempt === 1;
  const unavailable = async (reason: "github_used" | "github_checking"): Promise<boolean> => {
    // GitHub not answering takes nothing from an account that was already let in without it.
    if (reason === "github_checking" && account.unverified_admitted_at != null && account.free_github_hold == null) return false;
    return applyHold(env, account, exempt ? null : reason, ctx);
  };
  if (facts.grant_state === "active" && facts.github_user_id != null) {
    if (facts.holder != null && facts.holder !== account.user_id) return unavailable("github_used");
    let createdAt: number | null | "disconnected" = facts.github_created_at;
    if (createdAt == null) createdAt = await fetchGithubAge(env, account.user_id, facts, ctx.now);
    if (createdAt === "disconnected") return withoutGithub(env, account, ctx);
    if (createdAt == null) return unavailable("github_checking");
    if (ctx.now - createdAt < CLOUD_FREE_GITHUB_MIN_AGE_MS) return withoutGithub(env, account, ctx, "github_too_new");
    // A stored age outlives the connection: before the claim, the GitHub account must still be connected (not revoked or deleted).
    const live = await githubConnected(env, account.user_id, ctx.now);
    if (live === "disconnected") return withoutGithub(env, account, ctx);
    if (live === "unknown") return unavailable("github_checking");
    // Another account can win the claim between the read and the insert.
    if (!(await claimGithub(env, account, facts.github_user_id, ctx))) return unavailable("github_used");
    return applyHold(env, account, null, ctx);
  }
  // Identity and repo access are separate: when there is no active GitHub App grant yet,
  // a verified `oauth_github` external account in Clerk still satisfies the free-plan identity rule.
  const clerk = await resolveClerkGithub(env, account, ctx.now, !exempt);
  if (clerk.kind === "unavailable") return holdUnsettled(env, account, ctx);
  if (clerk.kind === "none") return withoutGithub(env, account, ctx);
  const idFacts = await readGithubIdFacts(env.DB, clerk.github.id);
  if (idFacts.blocked_github_id != null) return handleBlockedGithub(env, account, idFacts.blocked_github_id, ctx);
  if (idFacts.holder != null && idFacts.holder !== account.user_id) return unavailable("github_used");
  if (idFacts.github_created_at == null && await githubIdProvenOldEnough(env.DB, clerk.github.id, ctx.now)) {
    logCloud("cloud.free_plan.github_age_proven", { userId: account.user_id });
  } else {
    const createdAt = idFacts.github_created_at ?? await fetchPublicGithubAge(
      env,
      account,
      clerk.github.id,
      idFacts.next_check_at,
      idFacts.failures,
      ctx.now,
    );
    if (createdAt === "not_found") return withoutGithub(env, account, ctx);
    if (createdAt == null) return unavailable("github_checking");
    if (ctx.now - createdAt < CLOUD_FREE_GITHUB_MIN_AGE_MS) return withoutGithub(env, account, ctx, "github_too_new");
  }
  if (!(await claimGithub(env, account, clerk.github.id, ctx))) return unavailable("github_used");
  return applyHold(env, account, null, ctx);
}

/** The minute of every ten the cron looks at accounts waiting on a GitHub check. */
const CHECK_RETRY_MINUTE = 1;
const CHECK_RETRY_BATCH = 10;
/** An account nobody came back to in this long stops being tried; its next visit settles it. */
const CHECK_RETRY_WINDOW_MS = 7 * DAY_MS;

/**
 * Settles a few accounts held as `github_checking`, so a failed check clears
 * without waiting for the person's next visit. The settle's own backoff still
 * decides when GitHub is asked; picked at random, so accounts that keep
 * failing never hold the others back. One indexed read when none waits.
 */
export async function retryGithubChecks(env: CloudEnv, scheduledMs: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (new Date(scheduledMs).getUTCMinutes() % 10 !== CHECK_RETRY_MINUTE) return;
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    select user_id from cloud_accounts
    where free_github_hold = 'github_checking' and updated_at > ? and deleted_at is null and ${freeRulesSql()}
    order by random() limit ?
  `).bind(now - CHECK_RETRY_WINDOW_MS, CHECK_RETRY_BATCH).all<{ user_id: string }>();
  let released = 0;
  for (const row of results) {
    const account = await loadAccount(env, row.user_id, now);
    await settleFreePlanGithub(env, account, { now, waitUntil });
    if (account.free_github_hold == null) released += 1;
  }
  if (results.length) logCloud("cloud.free_plan.github_checks_retried", { tried: results.length, released });
}

async function readHoldDetails(env: CloudEnv, account: AccountRow): Promise<{ github_created_at: number | null; github_login: string | null }> {
  const facts = await readFacts(env, account.user_id);
  if (facts.grant_state === "active" && facts.github_user_id != null) {
    return { github_created_at: facts.github_created_at, github_login: facts.github_login };
  }
  const clerk = await resolveClerkGithub(env, account, Date.now(), false);
  if (clerk.kind === "found") {
    const age = await env.DB.prepare("select github_created_at from github_account_ages where github_user_id = ?")
      .bind(clerk.github.id)
      .first<{ github_created_at: number | null }>();
    return { github_created_at: age?.github_created_at ?? null, github_login: clerk.github.login };
  }
  return { github_created_at: facts.github_created_at, github_login: facts.github_login };
}

/**
 * The dashboard's view of the GitHub rules, from what is stored (no GitHub
 * call). `ok` for a paid plan (as the person sees it: the account test tool's
 * plan too, `shownRulesOf`), an exempt account, or one admitted or verified.
 */
export async function freePlanGithubOf(
  env: CloudEnv,
  account: AccountRow,
  purpose?: "computers" | "build" | "phone" | "project",
): Promise<CloudFreePlanGithub> {
  const hold = holdOf(account);
  if (!hold || shownRulesOf(account) !== "free") {
    const canUnlockWithCard = !hold && shownRulesOf(account) === "free"
      && (settledCardOffer.get(account) ?? await canUnlockFreeWithCard(env, account));
    let githubLogin: string | null = null;
    let oldEnoughAt: number | null = null;
    if (canUnlockWithCard) {
      const facts = await readHoldDetails(env, account);
      if (facts.github_created_at != null && Date.now() - facts.github_created_at < CLOUD_FREE_GITHUB_MIN_AGE_MS) {
        githubLogin = facts.github_login;
        oldEnoughAt = facts.github_created_at + CLOUD_FREE_GITHUB_MIN_AGE_MS;
      }
    }
    return { state: "ok", oldEnoughAt, canUnlockWithCard, githubLogin, sentence: null };
  }
  const state = STATE_OF[hold];
  const facts = state === "too_new" || state === "used" ? await readHoldDetails(env, account) : null;
  const oldEnoughAt = state === "too_new" && facts?.github_created_at != null ? facts.github_created_at + CLOUD_FREE_GITHUB_MIN_AGE_MS : null;
  const burstCardUnlock = state === "no_github"
    && account.free_refused_at == null
    && (await readCloudSettings(env)).free_github_gate === "open"
    && await isSignupBurstAccount(env, account.user_id)
    && !await isCloudBlocked(env, account.user_id);
  return {
    state,
    oldEnoughAt,
    canUnlockWithCard: state === "too_new" || burstCardUnlock,
    githubLogin: facts?.github_login ?? null,
    sentence: cloudFreeGithubSentence(state, { oldEnoughAt, plusIncludedMilli: CLOUD_PLANS.plus.includedMilli, githubLogin: facts?.github_login ?? null, purpose }),
  };
}

const STATE_OF: Record<FreeGithubHold, Exclude<CloudFreePlanGithubState, "ok">> = {
  no_github: "no_github",
  github_too_new: "too_new",
  github_used: "used",
  github_checking: "checking",
};

const holdOf = (account: Pick<AccountRow, "free_github_hold">): FreeGithubHold | null =>
  account.free_github_hold != null && HOLDS.has(account.free_github_hold) ? account.free_github_hold as FreeGithubHold : null;

/**
 * Whether a Free account has an active `free_github_hold` that blocks Free compute/ad windows.
 * Paid and comp plans are never held. A card on file (`free_card_unlocked_at` or existing
 * `stripe_subscription_id`) overrides non-`github_used` holds just as `phones.ts` and
 * `hostedRepos.ts` do; `github_used` (duplicate/blocked GitHub) always stays held on Free.
 */
export function isFreeGithubHeld(
  account: Pick<AccountRow, "plan" | "stripe_status" | "comp_plan" | "free_github_hold" | "free_card_unlocked_at" | "stripe_subscription_id">,
): boolean {
  if (accountRules(account) !== "free") return false;
  const hold = holdOf(account);
  if (!hold) return false;
  if (hold !== "github_used" && cardOnFile(account)) return false;
  return true;
}

/**
 * Lazily settles a stale `free_github_hold` on routes that did not pre-settle in the top-level
 * router (e.g. chat wakes, resizes, automations, ad proofs, server-side wakes). Zero DB cost when unheld.
 */
export async function settleIfFreeGithubHeld(env: CloudEnv, account: AccountRow, ctx: Ctx): Promise<boolean> {
  if (!isFreeGithubHeld(account)) return false;
  return settleFreePlanGithub(env, account, ctx);
}

/** A card saved with no charge, or a paid plan before (a subscription on file). */
const cardOnFile = (account: Pick<AccountRow, "free_card_unlocked_at" | "stripe_subscription_id">): boolean =>
  account.free_card_unlocked_at != null || account.stripe_subscription_id != null;

/* ---- ADE Free Models (`freeModels.ts`) ---- */

/** The account fields the ADE Free Models lock reads. */
export type FreeModelsLockFields = Pick<AccountRow, "plan" | "stripe_status" | "comp_plan" | "free_github_hold" | "free_card_unlocked_at" | "stripe_subscription_id">;

/**
 * ADE Free Models follow the free plan's GitHub rule: the hold that keeps
 * them locked, or null. A paid plan never is. A card on file unlocks them
 * whatever the hold, a GitHub account that is missing or already gave its
 * free plan to another ADE account included (the free hours stay held then:
 * a card unlocks those only for a GitHub account that is too new). The hold
 * read is the one `settle` keeps; `settleForFreeModels` settles it where
 * these models are used.
 */
export function freeModelsHoldOf(account: FreeModelsLockFields): FreeGithubHold | null {
  if (accountRules(account) !== "free" || cardOnFile(account)) return null;
  return holdOf(account);
}

/**
 * Settles the GitHub rules where ADE Free Models are used (their answer and
 * "this chat is open" notes), so an account that never read its state is
 * held as well. A paid plan skips it. A card skips it unless there's still
 * an age hold to release. The settle's own backoff keeps GitHub calls rare.
 */
export async function settleForFreeModels(env: CloudEnv, account: AccountRow, ctx: Ctx): Promise<void> {
  if (accountRules(account) !== "free" || (cardOnFile(account) && account.free_github_hold !== "github_too_new")) return;
  await settleFreePlanGithub(env, account, ctx);
}

/** The account state's `freeModels.locked`, or undefined while they are unlocked. */
export async function freeModelsLockOf(env: CloudEnv, account: AccountRow): Promise<CloudFreeModelsLock | undefined> {
  const hold = freeModelsHoldOf(account);
  if (!hold) return undefined;
  const reason = STATE_OF[hold];
  const facts = reason === "too_new" || reason === "used" ? await readHoldDetails(env, account) : null;
  const oldEnoughAt = reason === "too_new" && facts?.github_created_at != null ? facts.github_created_at + CLOUD_FREE_GITHUB_MIN_AGE_MS : null;
  return {
    reason,
    oldEnoughAt,
    githubLogin: facts?.github_login ?? null,
    // A check still running clears on its own.
    canUnlockWithCard: reason !== "checking",
    sentence: freeModelsLockSentence(reason, oldEnoughAt, facts?.github_login ?? null),
  };
}

/** The one sentence for each reason ADE Free Models are locked. */
export function freeModelsLockSentence(
  reason: CloudFreeModelsLock["reason"],
  oldEnoughAt: number | null = null,
  githubLogin: string | null = null,
): string {
  const login = githubLogin?.trim() ? `@${githubLogin.trim().replace(/^@/, "")}` : null;
  switch (reason) {
    case "no_github":
      return "DAEX Free Models need a GitHub account at least 30 days old, or a payment card. Connect GitHub, or add a card (no charge) to unlock them.";
    case "too_new":
      return oldEnoughAt != null
        ? `${login ? `GitHub account ${login}` : "Your GitHub account"} is under 30 days old, so DAEX Free Models unlock on ${formatCloudFreeGithubDay(oldEnoughAt)}. Switch to another GitHub account or add a card (no charge) to unlock them now.`
        : `${login ? `GitHub account ${login}` : "Your GitHub account"} is under 30 days old, so DAEX Free Models unlock when it is 30 days old. Switch to another GitHub account or add a card (no charge) to unlock them now.`;
    case "used":
      return `${login ? `GitHub account ${login}` : "This GitHub account"} already unlocked DAEX Free Models on another DAEX account. Switch to a different GitHub account or add a card (no charge) to unlock them here.`;
    case "checking":
      return "Checking your GitHub account… DAEX Free Models unlock once that's done.";
  }
}

/** Marks the account unlocked by a saved card (once, and never a deleted one), then settles the rules so the hours come back now. False when nothing changed. */
export async function unlockFreePlanWithCard(env: CloudEnv, account: AccountRow, source: "checkout" | "card_on_file", ctx: Ctx): Promise<boolean> {
  const result = await env.DB.prepare(`update cloud_accounts set free_card_unlocked_at = ?1, updated_at = ?1
    where user_id = ?2 and free_card_unlocked_at is null and deleted_at is null and not exists (select 1 from account_erasures where user_id = ?2)`)
    .bind(ctx.now, account.user_id).run();
  if (result.meta.changes !== 1) return false;
  account.free_card_unlocked_at = ctx.now;
  logCloud("cloud.free_plan.card_unlocked", { userId: account.user_id, source });
  captureCloudFreePlan(env, ctx.waitUntil, account.user_id, "card_unlocked", null, ctx.now);
  await settleFreePlanGithub(env, account, ctx);
  return true;
}
