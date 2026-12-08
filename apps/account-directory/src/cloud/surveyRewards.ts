import { captureCloudAction, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_PATHS,
  CLOUD_SURVEY_REWARD_COOLDOWN_DAYS,
  CLOUD_SURVEY_REWARD_LIFETIME_LIMIT,
  CLOUD_SURVEY_REWARD_MILLI,
  CLOUD_SURVEY_REWARD_MIN_ACCOUNT_AGE_DAYS,
  CLOUD_SURVEY_REWARD_MIN_FEEDBACK_CHARS,
  CLOUD_SURVEY_REWARD_MIN_SHOWN_MS,
  CLOUD_SURVEY_REWARD_REASON,
  type CloudSurveyRewardKey,
  type CloudSurveyRewardReason,
  type CloudSurveyRewardResult,
} from "./contract";
import { readClerkUser } from "./email";
import { readComputerSignal, serverComputerHash } from "./freePlan";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson, tooManyRequests } from "./http";
import { loadAccount, logCloud, planIdOf, reportCloudFailure, takeRequest, type AccountRow, type CloudEnv } from "./store";

/**
 * In-app survey rewards (`POST /cloud/surveys/reward`): grants 5 earned
 * DAEX Cloud hours (`CLOUD_SURVEY_REWARD_MILLI`) for one genuine completed
 * survey, using the same append-only `cloud_earned_hours` ledger and physical-
 * computer HMAC dedupe as referrals (`referrals.ts`, `freePlan.ts`).
 *
 * Anti-abuse rules (all enforced server-side):
 * - Requires a real physical computer signal (`x-ade-computer`) — headless
 *   requests without a machine id cannot farm rewards.
 * - Requires genuine open-text feedback (`isGenuineSurveyFeedback`) and a
 *   minimum dwell time on the survey card (`CLOUD_SURVEY_REWARD_MIN_SHOWN_MS`).
 * - Account must be at least 3 days old (from Clerk creation time), have real
 *   product activity (a registered machine, seen computer, or saved cloud chat),
 *   and not be refused on a shared free-plan computer.
 * - One reward per `(survey_id, computer_hash)` and per `(user_id, survey_id)`,
 *   at most one reward every 60 days per account and per computer, and a
 *   lifetime cap of 3 rewards per account and per computer.
 * - Race-safe: the D1 batch enforces all caps and unique keys inside one
 *   transaction and recomputes `earned_granted_milli` from `cloud_earned_hours`.
 */

const DAY_MS = 24 * 60 * 60_000;
const MIN_ACCOUNT_AGE_MS = CLOUD_SURVEY_REWARD_MIN_ACCOUNT_AGE_DAYS * DAY_MS;
const COOLDOWN_MS = CLOUD_SURVEY_REWARD_COOLDOWN_DAYS * DAY_MS;
const SURVEY_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SURVEY_KEYS: ReadonlySet<string> = new Set<CloudSurveyRewardKey>(["pmf", "returning", "early"]);
const MAX_OPEN_RESPONSES = 10;
const MAX_OPEN_RESPONSE_CHARS = 2_000;
const MIN_DISTINCT_WORDS = 4;
const MIN_UNIQUE_CHARS = 8;
const MAX_SINGLE_CHAR_SHARE = 0.4;
const MIN_DISTINCT_WORD_RATIO = 0.5;

const CLERK_RETRY_MS = 10 * 60_000;
const clerkRetryAt = new Map<string, number>();

type Ctx = { now: number; waitUntil: CloudWaitUntil };

const GRANT_LANDED_SQL = `
  update cloud_accounts set
    earned_granted_milli = (select coalesce(sum(milli), 0) from cloud_earned_hours g where g.user_id = cloud_accounts.user_id),
    hours_restored_at = case when warned_zero_at is not null then ? else hours_restored_at end,
    warned_zero_at = null, updated_at = ?`;

/**
 * Whether at least one open-text answer looks like genuine human feedback
 * rather than empty, gibberish, repeated characters, or repeated filler words.
 */
export function isGenuineSurveyFeedback(responses: readonly string[]): boolean {
  for (const raw of responses) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().replace(/\s+/g, " ");
    if (normalized.length < CLOUD_SURVEY_REWARD_MIN_FEEDBACK_CHARS) continue;

    // Extract alphabetic/Unicode letter words of at least 2 letters.
    const words = normalized
      .toLowerCase()
      .match(/\p{L}{2,}/gu) ?? [];
    if (words.length < MIN_DISTINCT_WORDS) continue;
    const distinctWords = new Set(words);
    if (distinctWords.size < MIN_DISTINCT_WORDS) continue;
    if (distinctWords.size / words.length < MIN_DISTINCT_WORD_RATIO) continue;

    // Reject single-character or tiny-alphabet keyboard mashing.
    const letters = normalized.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    if (letters.length < CLOUD_SURVEY_REWARD_MIN_FEEDBACK_CHARS - 5) continue;
    const counts = new Map<string, number>();
    for (const ch of letters) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    if (counts.size < MIN_UNIQUE_CHARS) continue;
    const maxChar = Math.max(...counts.values());
    if (maxChar / letters.length > MAX_SINGLE_CHAR_SHARE) continue;

    return true;
  }
  return false;
}

async function accountCreatedAt(env: CloudEnv, account: AccountRow, now: number): Promise<number> {
  if (account.account_created_at != null) return account.account_created_at;
  if ((clerkRetryAt.get(account.user_id) ?? 0) > now) return account.created_at;
  const facts = await readClerkUser(env, account.user_id).catch((error: unknown) => {
    reportCloudFailure("cloud.survey_reward.clerk_read_failed", { message: error instanceof Error ? error.name : "unknown" }, "cloud-survey-rewards");
    return null;
  });
  if (!facts) {
    if (clerkRetryAt.size > 10_000) clerkRetryAt.clear();
    clerkRetryAt.set(account.user_id, now + CLERK_RETRY_MS);
    return account.created_at;
  }
  const createdAt = facts.createdAt ?? account.created_at;
  await env.DB.prepare("update cloud_accounts set account_created_at = ? where user_id = ?").bind(createdAt, account.user_id).run();
  account.account_created_at = createdAt;
  return createdAt;
}

function outcome(status: CloudSurveyRewardResult["status"], reason?: CloudSurveyRewardReason, milli = 0): Response {
  const result: CloudSurveyRewardResult = {
    status,
    milli,
    hours: milli / 1_000,
    ...(reason ? { reason } : {}),
  };
  return json(result);
}

type EligibilityRow = {
  has_machine: number;
  has_computer: number;
  has_chat: number;
  same_survey_user: number;
  same_survey_computer: number;
  user_count: number;
  user_last_at: number | null;
  computer_count: number;
  computer_last_at: number | null;
};

async function claimSurveyReward(request: Request, env: CloudEnv, userId: string, ctx: Ctx): Promise<Response> {
  if (!await takeRequest(env, userId, "survey_reward", ctx.now)) {
    return tooManyRequests("Too many survey reward attempts in the last hour. Try again later.");
  }

  const body = await readJson(request);
  if (!body) return fail("invalid_request", UNREADABLE_REQUEST_MESSAGE, 400);

  const surveyId = typeof body.surveyId === "string" ? body.surveyId.trim() : "";
  const surveyKey = typeof body.surveyKey === "string" ? body.surveyKey.trim().toLowerCase() : "";
  const answeredCount = typeof body.answeredCount === "number" && Number.isInteger(body.answeredCount) ? body.answeredCount : 0;
  const shownForMs = typeof body.shownForMs === "number" && Number.isFinite(body.shownForMs) ? body.shownForMs : null;
  const rawResponses = Array.isArray(body.openResponses) ? body.openResponses : [];

  if (!SURVEY_ID_RE.test(surveyId) || !SURVEY_KEYS.has(surveyKey) || answeredCount < 1) {
    return fail("invalid_request", "Invalid survey reward request.", 400);
  }
  const openResponses = rawResponses
    .slice(0, MAX_OPEN_RESPONSES)
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.slice(0, MAX_OPEN_RESPONSE_CHARS));

  if (shownForMs != null && shownForMs < CLOUD_SURVEY_REWARD_MIN_SHOWN_MS) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "too_fast" });
    return outcome("ineligible", "too_fast");
  }

  if (!isGenuineSurveyFeedback(openResponses)) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "needs_detail" });
    return outcome("needs_detail", "needs_detail");
  }

  const computerSignal = readComputerSignal(request);
  if (!computerSignal || computerSignal.kind !== "id") {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "computer_required" });
    return outcome("ineligible", "computer_required");
  }
  const computerHash = await serverComputerHash(env, computerSignal.clientHash);
  const account = await loadAccount(env, userId, ctx.now);

  if (account.free_refused_at != null) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "computer_already_claimed" });
    return outcome("ineligible", "computer_already_claimed");
  }

  const createdAt = await accountCreatedAt(env, account, ctx.now);
  if (ctx.now - createdAt < MIN_ACCOUNT_AGE_MS) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "account_too_new" });
    return outcome("ineligible", "account_too_new");
  }

  const eligibility = await env.DB.prepare(`
    select
      exists (select 1 from machines where user_id = ?1) as has_machine,
      exists (select 1 from cloud_account_computers where user_id = ?1) as has_computer,
      exists (select 1 from cloud_chat_copies where user_id = ?1) as has_chat,
      exists (select 1 from cloud_earned_hours where user_id = ?1 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?2) as same_survey_user,
      exists (select 1 from cloud_survey_rewards where survey_id = ?2 and computer_hash = ?3) as same_survey_computer,
      (select count(*) from cloud_survey_rewards where user_id = ?1) as user_count,
      (select max(created_at) from cloud_survey_rewards where user_id = ?1) as user_last_at,
      (select count(*) from cloud_survey_rewards where computer_hash = ?3) as computer_count,
      (select max(created_at) from cloud_survey_rewards where computer_hash = ?3) as computer_last_at
  `).bind(userId, surveyId, computerHash).first<EligibilityRow>();

  const hasActivity = Boolean(eligibility?.has_machine || eligibility?.has_computer || eligibility?.has_chat);
  if (!hasActivity) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "no_activity" });
    return outcome("ineligible", "no_activity");
  }
  if (eligibility?.same_survey_user || eligibility?.same_survey_computer) {
    return outcome("already_claimed", "already_claimed");
  }
  const userCount = Number(eligibility?.user_count ?? 0);
  const computerCount = Number(eligibility?.computer_count ?? 0);
  if (userCount >= CLOUD_SURVEY_REWARD_LIFETIME_LIMIT || computerCount >= CLOUD_SURVEY_REWARD_LIFETIME_LIMIT) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "cap_reached" });
    return outcome("ineligible", "cap_reached");
  }
  const cooldownCutoff = ctx.now - COOLDOWN_MS;
  const userLast = eligibility?.user_last_at != null ? Number(eligibility.user_last_at) : null;
  const computerLast = eligibility?.computer_last_at != null ? Number(eligibility.computer_last_at) : null;
  if ((userLast != null && userLast > cooldownCutoff) || (computerLast != null && computerLast > cooldownCutoff)) {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason: "cooldown" });
    return outcome("ineligible", "cooldown");
  }

  // Race-safe atomic grant: re-checks unique keys, cooldown and lifetime caps
  // inside the transaction so concurrent requests can never grant twice.
  const batch = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_survey_rewards (survey_id, computer_hash, user_id, created_at)
      select ?1, ?2, ?3, ?4
      where not exists (select 1 from cloud_earned_hours where user_id = ?3 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?1)
        and (select count(*) from cloud_survey_rewards where user_id = ?3) < ?5
        and (select count(*) from cloud_survey_rewards where computer_hash = ?2) < ?5
        and not exists (select 1 from cloud_survey_rewards where user_id = ?3 and created_at > ?6)
        and not exists (select 1 from cloud_survey_rewards where computer_hash = ?2 and created_at > ?6)
      on conflict (survey_id, computer_hash) do nothing
    `).bind(surveyId, computerHash, userId, ctx.now, CLOUD_SURVEY_REWARD_LIFETIME_LIMIT, cooldownCutoff),
    env.DB.prepare(`
      insert into cloud_earned_hours (user_id, milli, reason, reference, created_at)
      select ?1, ?2, '${CLOUD_SURVEY_REWARD_REASON}', ?3, ?4
      where exists (select 1 from cloud_survey_rewards where survey_id = ?3 and computer_hash = ?5 and user_id = ?1 and created_at = ?4)
      on conflict (user_id, reason, reference) do nothing
    `).bind(userId, CLOUD_SURVEY_REWARD_MILLI, surveyId, ctx.now, computerHash),
    env.DB.prepare(`
      ${GRANT_LANDED_SQL}
      where user_id = ?3
        and exists (select 1 from cloud_earned_hours where user_id = ?3 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?4)
    `).bind(ctx.now, ctx.now, userId, surveyId),
  ]);

  const inserted = (batch[1]?.meta?.changes ?? 0) === 1;
  if (!inserted) {
    return outcome("already_claimed", "already_claimed");
  }

  logCloud("cloud.survey_reward.granted", { userId, surveyKey, milli: CLOUD_SURVEY_REWARD_MILLI });
  captureCloudAction(
    env,
    ctx.waitUntil,
    userId,
    { action: "survey_reward", plan: planIdOf(account), origin: "person" },
    surveyId,
    ctx.now,
  );
  return outcome("granted", undefined, CLOUD_SURVEY_REWARD_MILLI);
}

/** `/cloud/surveys/reward`, behind the `/cloud` access gate. Null for any other path. */
export async function routeSurveyRewards(request: Request, path: string, env: CloudEnv, userId: string, ctx: Ctx): Promise<Response | null> {
  if (path !== CLOUD_PATHS.surveysReward) return null;
  if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
  return claimSurveyReward(request, env, userId, ctx);
}
