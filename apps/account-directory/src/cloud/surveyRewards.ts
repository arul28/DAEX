import { captureCloudAction, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_PATHS,
  CLOUD_SURVEY_REWARD_COOLDOWN_DAYS,
  CLOUD_SURVEY_REWARD_KEYS,
  CLOUD_SURVEY_REWARD_LIFETIME_LIMIT,
  CLOUD_SURVEY_REWARD_MILLI,
  CLOUD_SURVEY_REWARD_MIN_ACCOUNT_AGE_DAYS,
  CLOUD_SURVEY_REWARD_MIN_FEEDBACK_CHARS,
  CLOUD_SURVEY_REWARD_MIN_SHOWN_MS,
  CLOUD_SURVEY_REWARD_REASON,
  type CloudSurveyRewardReason,
  type CloudSurveyRewardResult,
  type CloudSurveyRewardStatus,
} from "./contract";
import { readComputerSignal, serverComputerHash } from "./freePlan";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson, tooManyRequests } from "./http";
import {
  GRANT_LANDED_SQL,
  isCompAccount,
  isProduction,
  loadAccount,
  logCloud,
  planIdOf,
  reportCloudFailure,
  resolveAccountCreatedAt,
  takeRequest,
  type CloudEnv,
} from "./store";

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
 * - Account must be active (not deleted), at least 3 days old (from Clerk
 *   creation time), have real product activity (a registered machine, seen
 *   computer, or saved cloud chat), and not share a computer already claimed
 *   by another account on the free plan.
 * - One reward per `(survey_id, computer_hash)` and per `(user_id, survey_id)`,
 *   at most one reward every 60 days per account and per computer, and a
 *   lifetime cap of 3 rewards per account and per computer.
 * - Race-safe: the D1 batch enforces all caps, deletion guard, and unique keys
 *   inside one transaction and recomputes `earned_granted_milli` only when the
 *   grant row actually landed in this request.
 */

const DAY_MS = 24 * 60 * 60_000;
const MIN_ACCOUNT_AGE_MS = CLOUD_SURVEY_REWARD_MIN_ACCOUNT_AGE_DAYS * DAY_MS;
const COOLDOWN_MS = CLOUD_SURVEY_REWARD_COOLDOWN_DAYS * DAY_MS;
const SURVEY_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SURVEY_KEYS: ReadonlySet<string> = new Set(CLOUD_SURVEY_REWARD_KEYS);
const MAX_OPEN_RESPONSES = 10;
const MAX_OPEN_RESPONSE_CHARS = 2_000;
const MIN_DISTINCT_WORDS = 4;
const MIN_UNIQUE_CHARS = 8;
const MIN_UNIQUE_CJK_CHARS = 10;
const MAX_SINGLE_CHAR_SHARE = 0.4;
const MIN_DISTINCT_WORD_RATIO = 0.5;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const SURVEY_NAME_KEY_RE = /^\s*\[ade:([a-z]+)\]/i;
const SURVEY_LIST_CACHE_MS = 5 * 60_000;
const SURVEY_LIST_TIMEOUT_MS = 3_000;

let activeSurveyCache: { key: string; fetchedAt: number; surveys: Map<string, string> } | null = null;

/**
 * Verifies `(surveyId, surveyKey)` against PostHog's public active surveys list
 * when `POSTHOG_PROJECT_TOKEN` is configured, so fabricated survey IDs cannot
 * claim Cloud hours. Cached for 5 minutes per isolate; fails closed if PostHog
 * is unreachable while configured.
 */
async function verifyActivePostHogSurvey(
  env: CloudEnv,
  surveyId: string,
  surveyKey: string,
  now: number,
): Promise<"valid" | "invalid" | "unavailable"> {
  const token = env.POSTHOG_PROJECT_TOKEN?.trim();
  if (!token) return isProduction(env) ? "unavailable" : "valid";
  const host = (env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
  const cacheKey = `${host}|${token}`;
  if (activeSurveyCache && activeSurveyCache.key === cacheKey && now >= activeSurveyCache.fetchedAt && now - activeSurveyCache.fetchedAt < SURVEY_LIST_CACHE_MS) {
    return activeSurveyCache.surveys.get(surveyId) === surveyKey ? "valid" : "invalid";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SURVEY_LIST_TIMEOUT_MS);
  try {
    const response = await fetch(`${host}/api/surveys/?token=${encodeURIComponent(token)}`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return "unavailable";
    }
    const payload = await response.json() as { surveys?: unknown };
    const rawList = Array.isArray(payload?.surveys) ? payload.surveys : [];
    const surveys = new Map<string, string>();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.archived === true) continue;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const name = typeof rec.name === "string" ? rec.name : "";
      const startDate = typeof rec.start_date === "string" ? Date.parse(rec.start_date) : Number.NaN;
      const endDate = typeof rec.end_date === "string" ? Date.parse(rec.end_date) : Number.NaN;
      if (!id || !Number.isFinite(startDate) || startDate > now) continue;
      if (Number.isFinite(endDate) && endDate <= now) continue;
      const match = SURVEY_NAME_KEY_RE.exec(name);
      const key = match?.[1]?.toLowerCase() ?? "";
      if (key && SURVEY_KEYS.has(key)) surveys.set(id, key);
    }
    activeSurveyCache = { key: cacheKey, fetchedAt: now, surveys };
    return surveys.get(surveyId) === surveyKey ? "valid" : "invalid";
  } catch (error) {
    reportCloudFailure("cloud.survey_reward.posthog_verify_failed", {
      message: error instanceof Error ? error.name : "unknown",
    }, "cloud-survey-rewards");
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

const SURVEY_CREATED_AT_SCOPE = {
  failureEvent: "cloud.survey_reward.clerk_read_failed",
  fingerprint: "cloud-survey-rewards",
  fallbackEvent: "cloud.survey_reward.created_at_fallback",
} as const;

type Ctx = { now: number; waitUntil: CloudWaitUntil };

/**
 * Whether at least one open-text answer looks like genuine human feedback
 * rather than empty, gibberish, repeated characters, or repeated filler words.
 * Supports both space-delimited scripts and CJK scripts without spaces.
 */
export function isGenuineSurveyFeedback(responses: readonly string[]): boolean {
  for (const raw of responses) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().replace(/\s+/g, " ");
    if (normalized.length < CLOUD_SURVEY_REWARD_MIN_FEEDBACK_CHARS) continue;

    const chars = [...normalized.toLowerCase().replace(/\s/g, "")];
    if (chars.length < MIN_UNIQUE_CHARS) continue;
    const charCounts = new Map<string, number>();
    let maxCharCount = 0;
    for (const ch of chars) {
      const next = (charCounts.get(ch) ?? 0) + 1;
      charCounts.set(ch, next);
      if (next > maxCharCount) maxCharCount = next;
    }
    if (charCounts.size < MIN_UNIQUE_CHARS) continue;
    if (maxCharCount / chars.length > MAX_SINGLE_CHAR_SHARE) continue;

    // Non-space-delimited CJK scripts: require diverse CJK characters directly.
    const cjkChars = normalized.match(CJK_CHAR_RE) ?? [];
    if (cjkChars.length >= MIN_UNIQUE_CJK_CHARS && new Set(cjkChars).size >= MIN_UNIQUE_CJK_CHARS) {
      return true;
    }

    // Space-delimited scripts: require diverse letter words and no repeated filler spam.
    const words = normalized.toLowerCase().match(/\p{L}{2,}/gu) ?? [];
    if (words.length < MIN_DISTINCT_WORDS) continue;
    const distinctWords = new Set(words);
    if (distinctWords.size < MIN_DISTINCT_WORDS) continue;
    if (distinctWords.size / words.length < MIN_DISTINCT_WORD_RATIO) continue;

    return true;
  }
  return false;
}

function outcome(
  status: CloudSurveyRewardStatus,
  reason?: CloudSurveyRewardReason,
  milli = 0,
): Response {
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
  free_claimed_by_other: number;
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

  const refuse = (reason: CloudSurveyRewardReason, status: CloudSurveyRewardStatus = "ineligible"): Response => {
    logCloud("cloud.survey_reward.refused", { userId, surveyKey, reason });
    return outcome(status, reason);
  };

  if (shownForMs == null || shownForMs < CLOUD_SURVEY_REWARD_MIN_SHOWN_MS) {
    return refuse("too_fast");
  }
  if (!isGenuineSurveyFeedback(openResponses)) {
    return refuse("needs_detail", "needs_detail");
  }
  const surveyCheck = await verifyActivePostHogSurvey(env, surveyId, surveyKey, ctx.now);
  if (surveyCheck === "invalid") {
    return refuse("invalid_survey");
  }
  if (surveyCheck === "unavailable") {
    return fail("service_unavailable", "Survey rewards are temporarily unavailable.", 503);
  }

  const computerSignal = readComputerSignal(request);
  if (!computerSignal || computerSignal.kind !== "id") {
    return refuse("computer_required");
  }
  if (isProduction(env) && !env.CLOUD_CHAT_MASTER_KEY?.trim()) {
    reportCloudFailure("cloud.survey_reward.computer_key_missing", {}, "cloud-survey-rewards");
    return fail("service_unavailable", "Survey rewards are temporarily unavailable.", 503);
  }
  const computerHash = await serverComputerHash(env, computerSignal.clientHash);
  const account = await loadAccount(env, userId, ctx.now);

  if (account.deleted_at != null) {
    return refuse("no_activity");
  }
  if (account.free_refused_at != null) {
    return refuse("computer_already_claimed");
  }

  const createdAt = await resolveAccountCreatedAt(env, account, ctx.now, SURVEY_CREATED_AT_SCOPE);
  if (ctx.now - createdAt < MIN_ACCOUNT_AGE_MS) {
    return refuse("account_too_new");
  }

  const eligibility = await env.DB.prepare(`
    select
      exists (select 1 from machines where user_id = ?1) as has_machine,
      exists (select 1 from cloud_account_computers where user_id = ?1) as has_computer,
      exists (select 1 from cloud_chat_copies where user_id = ?1) as has_chat,
      exists (select 1 from cloud_free_plan_claims where computer_hash = ?3 and user_id != ?1) as free_claimed_by_other,
      exists (select 1 from cloud_earned_hours where user_id = ?1 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?2) as same_survey_user,
      exists (select 1 from cloud_survey_rewards where survey_id = ?2 and computer_hash = ?3) as same_survey_computer,
      (select count(*) from cloud_survey_rewards where user_id = ?1) as user_count,
      (select max(created_at) from cloud_survey_rewards where user_id = ?1) as user_last_at,
      (select count(*) from cloud_survey_rewards where computer_hash = ?3) as computer_count,
      (select max(created_at) from cloud_survey_rewards where computer_hash = ?3) as computer_last_at
  `).bind(userId, surveyId, computerHash).first<EligibilityRow>();

  if (eligibility?.free_claimed_by_other) {
    return refuse("computer_already_claimed");
  }
  const hasActivity = Boolean(eligibility?.has_machine || eligibility?.has_computer || eligibility?.has_chat);
  if (!hasActivity) {
    return refuse("no_activity");
  }
  if (eligibility?.same_survey_user || eligibility?.same_survey_computer) {
    return outcome("already_claimed", "already_claimed");
  }
  const userCount = Number(eligibility?.user_count ?? 0);
  const computerCount = Number(eligibility?.computer_count ?? 0);
  if (userCount >= CLOUD_SURVEY_REWARD_LIFETIME_LIMIT || computerCount >= CLOUD_SURVEY_REWARD_LIFETIME_LIMIT) {
    return refuse("cap_reached");
  }
  const cooldownCutoff = ctx.now - COOLDOWN_MS;
  const userLast = eligibility?.user_last_at != null ? Number(eligibility.user_last_at) : null;
  const computerLast = eligibility?.computer_last_at != null ? Number(eligibility.computer_last_at) : null;
  if ((userLast != null && userLast > cooldownCutoff) || (computerLast != null && computerLast > cooldownCutoff)) {
    return refuse("cooldown");
  }

  // Race-safe atomic grant: re-checks deletion, shared-computer free-plan claim,
  // unique keys, cooldown and lifetime caps inside one D1 transaction, and only
  // updates cloud_accounts when this exact request's earned-hours row landed.
  const batch = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_survey_rewards (survey_id, computer_hash, user_id, created_at)
      select ?1, ?2, ?3, ?4
      where not exists (select 1 from cloud_accounts where user_id = ?3 and deleted_at is not null)
        and not exists (select 1 from cloud_free_plan_claims where computer_hash = ?2 and user_id != ?3)
        and not exists (select 1 from cloud_earned_hours where user_id = ?3 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?1)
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
        and deleted_at is null
        and exists (select 1 from cloud_earned_hours where user_id = ?3 and reason = '${CLOUD_SURVEY_REWARD_REASON}' and reference = ?4 and created_at = ?1)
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
    { action: "survey_reward", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), origin: "person" },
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
