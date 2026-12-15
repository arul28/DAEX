import * as Sentry from "@sentry/cloudflare";
import { authenticate, type CallerTokenEnv, type CallerTokenFailureReason } from "./callerToken";
import { captureJevBonus, type CloudWaitUntil } from "./cloud/analytics";
import type { CloudPlanId } from "./cloud/contract";
import { limitsPlanIdOf, type AccountRow } from "./cloud/store";
import { JEV_IMAGES_HEADER, readJevBonusRequest } from "./jevBonusRequest";
import { logJevBonusRequest } from "./logging";
import { refuseSignedOutMachine } from "./machineGrants";
import { dailyLimitVar, secondsUntilNextUtcDay, utcDayKey } from "./sinkUtils";

/**
 * `POST /jev/systemone`: the ADE bonus for Jev (README, "Jev bonus").
 *
 * The ADE brain tries OpenCode's free Jev first; when that day's free
 * allowance is out it sends the same `{state, questions}` here. The Worker
 * forwards it to TypeSafe's Jev API with ADE's key, which lives only here as
 * the `JEV_API_KEY` secret, and answers with TypeSafe's response unchanged.
 *
 * Each signed-in account gets its plan's calls a UTC day
 * (`DEFAULT_DAILY_LIMITS`), and the fleet two ceilings: calls
 * (`JEV_BONUS_DAILY_GLOBAL_LIMIT`) and input tokens
 * (`JEV_BONUS_DAILY_GLOBAL_TOKEN_LIMIT`). TypeSafe bills input tokens only, and
 * one image call can cost as much as many text calls, so the token ceiling is
 * the one in dollars. A call TypeSafe did not answer gives its slot back.
 * Nothing about the question, image or answer is stored or logged: counts,
 * status and timing only. Images are opt-in per call (`jevBonusRequest.ts`).
 *
 * A Worker without the key answers 503 `jev_unavailable`; the brain then
 * falls back to its built-in rules, as it does for any failure here. Every
 * failure that is ADE's to fix (no key, a refused key, the spend cap, TypeSafe
 * down) is also a Sentry issue (`reportBonusProblem`): the brain falls back
 * quietly, so without one a dead key would look like nobody using Jev.
 */

export const JEV_BONUS_PATH = "/jev/systemone";
const UPSTREAM_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";
const DEFAULT_DAILY_LIMITS: Readonly<Record<CloudPlanId, number>> = { free: 1_500, plus: 5_000, pro: 10_000, max: 15_000 };
const DEFAULT_GLOBAL_DAILY_LIMIT = 500_000;
/** About $42 at TypeSafe's $0.042 per million input tokens. */
const DEFAULT_GLOBAL_DAILY_TOKEN_LIMIT = 1_000_000_000;
const UPSTREAM_TIMEOUT_MS = 10_000;
/** The most one request can cost: Jev's context length. */
const MAX_REQUEST_TOKENS = 64_000;
/** Rows of `jev_bonus_days` that count the fleet; a Clerk user id never looks like these. */
const GLOBAL_ROW = "__all__";
const TOKEN_ROW = "__input_tokens__";
const KEEP_DAYS = 7;

export type JevBonusEnv = CallerTokenEnv & {
  DB: D1Database;
  /** TypeSafe's Jev API key. A secret. */
  JEV_API_KEY?: string;
  /** `jev-latest` unset. */
  JEV_MODEL?: string;
  /** Calls a UTC day on the free plan; each paid plan has its own. */
  JEV_BONUS_DAILY_LIMIT?: string;
  JEV_BONUS_DAILY_LIMIT_PLUS?: string;
  JEV_BONUS_DAILY_LIMIT_PRO?: string;
  JEV_BONUS_DAILY_LIMIT_MAX?: string;
  JEV_BONUS_DAILY_GLOBAL_LIMIT?: string;
  JEV_BONUS_DAILY_GLOBAL_TOKEN_LIMIT?: string;
  /** The largest body of a call with images, in bytes. */
  JEV_BONUS_MAX_IMAGE_BODY_BYTES?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
};

export const JEV_BONUS_ERRORS = {
  unavailable: "jev_unavailable",
  methodNotAllowed: "jev_method_not_allowed",
  badRequest: "jev_bad_request",
  exhausted: "jev_bonus_exhausted",
  upstream: "jev_upstream_failed",
} as const;

export function isJevBonusRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === JEV_BONUS_PATH;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

function dailyLimitOf(env: JevBonusEnv, plan: CloudPlanId): number {
  const raw = {
    free: env.JEV_BONUS_DAILY_LIMIT,
    plus: env.JEV_BONUS_DAILY_LIMIT_PLUS,
    pro: env.JEV_BONUS_DAILY_LIMIT_PRO,
    max: env.JEV_BONUS_DAILY_LIMIT_MAX,
  }[plan];
  return dailyLimitVar(raw, DEFAULT_DAILY_LIMITS[plan]);
}

/** The account's plan for limits. Reads only: an account that never used DAEX Cloud has no row and is Free. */
async function planOf(env: JevBonusEnv, userId: string): Promise<CloudPlanId> {
  const account = await env.DB.prepare(
    "select plan, paid_plan, stripe_status, test_plan, test_computers, test_hours_milli from cloud_accounts where user_id = ?",
  ).bind(userId).first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "test_plan" | "test_computers" | "test_hours_milli">>();
  return account ? limitsPlanIdOf(account) : "free";
}

async function storedCount(env: JevBonusEnv, day: string, row: string): Promise<number> {
  const stored = await env.DB.prepare("select count from jev_bonus_days where day = ? and user_id = ?")
    .bind(day, row).first<{ count: number }>();
  return stored ? Number(stored.count) : 0;
}

/** Adds a call's input tokens to the fleet's day. A lost count must not lose the caller's answer. */
async function addTokens(env: JevBonusEnv, day: string, tokens: number): Promise<void> {
  try {
    await env.DB.prepare(`
      insert into jev_bonus_days (day, user_id, count)
      values (?, ?, ?)
      on conflict(day, user_id) do update set count = count + excluded.count
    `).bind(day, TOKEN_ROW, tokens).run();
  } catch {
    // The fleet's call ceiling still bounds the day.
  }
}

/** One slot from a row, or false at its cap. The `where count < ?` is the cap. */
async function claim(env: JevBonusEnv, day: string, userId: string, cap: number): Promise<boolean> {
  if (cap <= 0) return false;
  const result = await env.DB.prepare(`
    insert into jev_bonus_days (day, user_id, count)
    values (?, ?, 1)
    on conflict(day, user_id) do update set count = count + 1
    where count < ?
  `).bind(day, userId, cap).run();
  return (result.meta?.changes ?? 0) === 1;
}

async function refund(env: JevBonusEnv, day: string, userId: string): Promise<void> {
  try {
    await env.DB.prepare(
      "update jev_bonus_days set count = count - 1 where day = ? and user_id = ? and count > 0",
    ).bind(day, userId).run();
  } catch {
    // One slot lost for the day is the safe direction.
  }
}

/** Every reason a call ends without TypeSafe's answer, as logged on `jev_bonus_request`. */
type JevBonusReason =
  | CallerTokenFailureReason
  | "machine_signed_out"
  | "method_not_allowed"
  | "not_configured"
  | "too_large"
  | "bad_request"
  | "account_cap"
  | "global_cap"
  | "global_token_cap"
  | "budget_unavailable"
  | "upstream_unreachable"
  | "upstream_body_failed"
  | "upstream_spend_cap"
  | "upstream_rate_limited"
  | "upstream_rejected"
  | "upstream_key_refused"
  | "upstream_failed";

/**
 * Failures that are ADE's, not the caller's, become one Sentry issue per
 * reason (`sentryScrub.admitEvent` caps each to a few an hour). Counts and
 * statuses only, like the log line. The caller's own problems (a bad token, a
 * bad request, its account's cap) are not ADE's to fix and stay log lines.
 */
const REPORTED_REASONS: Partial<Record<JevBonusReason, "warning" | "error">> = {
  not_configured: "error",
  upstream_key_refused: "error",
  upstream_spend_cap: "warning",
  upstream_rate_limited: "warning",
  upstream_failed: "error",
  upstream_unreachable: "warning",
  upstream_body_failed: "warning",
  budget_unavailable: "error",
  global_cap: "warning",
  global_token_cap: "warning",
};

function reportBonusProblem(reason: JevBonusReason | undefined, status: number, upstreamStatus: number | undefined): void {
  if (!reason) return;
  const level = REPORTED_REASONS[reason];
  if (!level) return;
  Sentry.captureMessage(`jev_bonus: ${reason}`, {
    level,
    fingerprint: ["jev_bonus", reason],
    tags: { "jev.reason": reason, "jev.status": String(status), ...(upstreamStatus != null ? { "jev.upstream_status": String(upstreamStatus) } : {}) },
  });
}

/** Out of calls until the next UTC midnight, when every count starts again. */
function exhaustedUntilMidnight(nowMs: number): Response {
  return json({ error: JEV_BONUS_ERRORS.exhausted }, 429, { "retry-after": String(secondsUntilNextUtcDay(nowMs)) });
}

/**
 * What the caller gets when TypeSafe did not answer 2xx. TypeSafe's own limit
 * passes through as a 429 the brain backs off from. A 402 is ADE's spend cap
 * on the key: the same 429 as our own caps, until the next UTC midnight, so
 * every brain stops asking for the day instead of retrying a spent key. A
 * refused key is ADE's problem, not the caller's: 503.
 */
function mapUpstreamFailure(status: number, headers: Headers, nowMs: number): { response: Response; reason: JevBonusReason } {
  if (status === 402) return { response: exhaustedUntilMidnight(nowMs), reason: "upstream_spend_cap" };
  if (status === 429) {
    const retryAfter = headers.get("retry-after");
    return {
      response: json({ error: JEV_BONUS_ERRORS.exhausted }, 429, retryAfter ? { "retry-after": retryAfter } : {}),
      reason: "upstream_rate_limited",
    };
  }
  // A 451 is TypeSafe refusing this one request, not an outage: answered as
  // a refused input so the brain's bonus breaker stays closed for the next call.
  // A 413 is an image past TypeSafe's own size limits.
  if (status === 400 || status === 413 || status === 422 || status === 451) {
    return { response: json({ error: JEV_BONUS_ERRORS.badRequest }, 400), reason: "upstream_rejected" };
  }
  if (status === 401 || status === 403) {
    return { response: json({ error: JEV_BONUS_ERRORS.unavailable }, 503), reason: "upstream_key_refused" };
  }
  return { response: json({ error: JEV_BONUS_ERRORS.upstream }, 502), reason: "upstream_failed" };
}

export async function handleJevBonusRequest(
  request: Request,
  env: JevBonusEnv,
  nowMs: number = Date.now(),
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const startedAt = performance.now();
  let upstreamStatus: number | undefined;
  let usage: { inputTokens?: number; outputTokens?: number } = {};
  let caller: string | null = null;
  let plan: CloudPlanId | undefined;
  let mode: "text" | "vision" | undefined;
  const finish = (response: Response, reason?: JevBonusReason): Response => {
    const call = {
      status: response.status,
      reason,
      plan,
      mode,
      inputTokens: usage.inputTokens,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
    logJevBonusRequest({ ...call, upstreamStatus, outputTokens: usage.outputTokens });
    reportBonusProblem(reason, response.status, upstreamStatus);
    if (caller) captureJevBonus(env, waitUntil, caller, call, nowMs);
    return response;
  };

  if (request.method !== "POST") {
    return finish(json({ error: JEV_BONUS_ERRORS.methodNotAllowed }, 405, { allow: "POST" }), "method_not_allowed");
  }
  const authentication = await authenticate(request, env);
  if (!authentication.ok) {
    const status = authentication.reason === "authentication unavailable" ? 503 : 401;
    return finish(json({ error: authentication.reason }, status), authentication.reason);
  }
  caller = authentication.userId;
  const signedOut = await refuseSignedOutMachine(request, authentication.userId, env);
  if (signedOut) return finish(signedOut, "machine_signed_out");
  const key = env.JEV_API_KEY?.trim();
  if (!key) return finish(json({ error: JEV_BONUS_ERRORS.unavailable }, 503), "not_configured");

  const read = await readJevBonusRequest(request, env.JEV_BONUS_MAX_IMAGE_BODY_BYTES);
  mode = read.mode;
  if (!read.ok) {
    return finish(json({ error: JEV_BONUS_ERRORS.badRequest }, read.reason === "too_large" ? 413 : 400), read.reason);
  }

  const day = utcDayKey(nowMs);
  const userId = authentication.userId;
  let dailyLimit = 0;
  const exhausted = (reason: JevBonusReason) => finish(exhaustedUntilMidnight(nowMs), reason);
  let accountClaimed = false;
  try {
    const [accountPlan, tokensUsed] = await Promise.all([planOf(env, userId), storedCount(env, day, TOKEN_ROW)]);
    plan = accountPlan;
    dailyLimit = dailyLimitOf(env, accountPlan);
    if (tokensUsed >= dailyLimitVar(env.JEV_BONUS_DAILY_GLOBAL_TOKEN_LIMIT, DEFAULT_GLOBAL_DAILY_TOKEN_LIMIT)) {
      return exhausted("global_token_cap");
    }
    if (!(await claim(env, day, userId, dailyLimit))) return exhausted("account_cap");
    accountClaimed = true;
    if (!(await claim(env, day, GLOBAL_ROW, dailyLimitVar(env.JEV_BONUS_DAILY_GLOBAL_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT)))) {
      await refund(env, day, userId);
      return exhausted("global_cap");
    }
  } catch {
    // The account's slot was taken but the fleet claim failed: give it back.
    if (accountClaimed) await refund(env, day, userId);
    return finish(json({ error: JEV_BONUS_ERRORS.unavailable }, 503), "budget_unavailable");
  }

  const giveBack = async () => {
    await refund(env, day, userId);
    await refund(env, day, GLOBAL_ROW);
  };
  const upstreamBody = JSON.stringify({ model: env.JEV_MODEL?.trim() || DEFAULT_MODEL, ...read.question });
  // For a call that may be billed but names no usage: about 4 characters a token.
  const estimatedTokens = Math.min(MAX_REQUEST_TOKENS, Math.ceil(upstreamBody.length / 4));
  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json",
        ...(mode === "vision" ? { [JEV_IMAGES_HEADER]: "true" } : {}),
      },
      body: upstreamBody,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    await giveBack();
    // TypeSafe had the question and may bill it, so a loop of timeouts still meets the token ceiling.
    if (error instanceof Error && error.name === "TimeoutError") await addTokens(env, day, estimatedTokens);
    return finish(json({ error: JEV_BONUS_ERRORS.upstream }, 502), "upstream_unreachable");
  }
  upstreamStatus = upstream.status;
  let body: string;
  try {
    // The timeout also covers the body; a stalled or broken read gives the slots back.
    body = await upstream.text();
  } catch {
    await giveBack();
    await addTokens(env, day, estimatedTokens);
    return finish(json({ error: JEV_BONUS_ERRORS.upstream }, 502), "upstream_body_failed");
  }
  if (!upstream.ok) {
    await giveBack();
    const failure = mapUpstreamFailure(upstream.status, upstream.headers, nowMs);
    return finish(failure.response, failure.reason);
  }
  try {
    const answer = JSON.parse(body) as { usage?: { input_tokens?: unknown; output_tokens?: unknown } };
    usage = {
      inputTokens: typeof answer.usage?.input_tokens === "number" ? answer.usage.input_tokens : undefined,
      outputTokens: typeof answer.usage?.output_tokens === "number" ? answer.usage.output_tokens : undefined,
    };
  } catch {
    // Passed through as-is; the brain reads a bad body as no answer.
  }
  const [, used] = await Promise.all([
    addTokens(env, day, usage.inputTokens ?? estimatedTokens),
    storedCount(env, day, userId).catch(() => null),
  ]);
  return finish(new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(used != null ? { "x-ade-jev-remaining": String(Math.max(0, dailyLimit - used)) } : {}),
    },
  }));
}

/** Cron: day rows older than a week. */
export async function cleanupJevBonusDays(env: { DB: D1Database }, nowMs: number = Date.now()): Promise<void> {
  const cutoff = utcDayKey(nowMs - KEEP_DAYS * 24 * 60 * 60 * 1000);
  await env.DB.prepare("delete from jev_bonus_days where day < ?").bind(cutoff).run();
}
