import type { AdeFreeModel } from "../../../desktop/src/shared/adeFreeModels";
import type { CloudWaitUntil } from "./analytics";
import { sendOwnerAlert } from "./blocks";
import { barReportLine, forfeitHold, holdAllowance, isHold, parkHold, releaseHold, settleHold, takeParkedHolds, usdMicros, type AllowanceHold, type HoldCost, type HoldRefusal } from "./freeModelsBar";
import { ALL, type GravityEnv } from "./gravity";
import { utcDay } from "./plans";
import { fallbackMode } from "./sponsoredSwitch";
export { fallbackMode };
import { CLOUD_SETTINGS, readCloudSettings, type CloudSettings } from "./settings";
import { countInSettings, logCloud, readTimeSetting, reportCloudFailure, reportOutage, writeSetting } from "./store";
import { fallbackAnswerReader, readRefusal, relayHeaders, relayPlain, tokenCount, watchedStream, type UpstreamRefusal } from "./freeModelsStream";
import { attachmentSize, BYTES_PER_TOKEN, estimatedInputTokens, IMAGE_TOKENS, imagesOnly, maxInputTokens, textOnly, withAttachmentNotes } from "./freeModelsContent";

/**
 * DAEX Free Models on DAEX's own key: OpenRouter's OpenAI-compatible API
 * behind the same aliases. Two kinds of call come here, past every rule of
 * `freeModels.ts`:
 * - the paid fallback of a model Gravity hosts, for a call Gravity couldn't
 *   answer (its retry-safe `provider_rate_limited`, DAEX's own minute for
 *   every account together, the account's day there, a call still uncovered
 *   after the server's card request, Gravity unreachable or slow to start,
 *   and every refusal `gravityFailed` names), or first (the switch at `only`,
 *   a chat inside its stretch here, or Gravity paused for a minute after
 *   failures in a row, `noteGravityFailure`). It reads text only: after Gravity, a
 *   chat's images and PDFs go as short notes;
 * - every call of a model only DAEX's key runs (`ownKeyModel`), with its images.
 * The person sees the same model name and the same ads; a call answered here
 * counts in the meter and the account's counts as any other.
 *
 * Money is bounded by the account's daily bar (`freeModelsBar.ts`): the call
 * holds an estimate of its cost before it goes, and is settled to its real
 * cost when it ends. A call the upstream refused, or a stream that broke
 * before its answer began, gives the hold back. An answer that ended without
 * its cost (the person stopped it) is settled by the minute cron from the
 * upstream's own record (`settleStoppedCalls`). A plain call whose answer was
 * lost, or an answered call that could not be counted, keeps its hold (its
 * work may have been done). Every account together has a hard limit a UTC day,
 * `free_models_fallback_hard_daily_usd`, held in the same write: past it no
 * call goes on this key until midnight. The owner gets one email a day when
 * the spending passes `free_models_fallback_daily_usd`, and one when the hard
 * limit first refuses a call.
 */

/**
 * Each alias on the fallback: OpenRouter's model id, and the highest price
 * per million tokens a host may charge (`provider.max_price`, dollars). The
 * ceiling also sets the call's worst case, and prices a call whose answer
 * carries no cost. An alias that isn't listed never comes here: a model
 * Gravity hosts gets the answer it gets without it, and one Gravity doesn't
 * host either is offered to nobody.
 *
 * `hosts` go first, in order; the rest follow by `FALLBACK_ROUTING`. That
 * sorts by list price alone, and an agent's steps are mostly cached input:
 * the host with the lowest list price gives little or no discount on it.
 * Measured 2026-12-15 on an 8-step turn of 25K tokens: DeepSeek 1017 $0.0033
 * by list price, $0.0015 to $0.0020 on these; 1214 $0.0062 and $0.0018. GLM's
 * lowest list price was also its cheapest turn.
 */
type FallbackPrices = { model: string; prompt: number; completion: number; maxInputTokens?: number; hosts?: readonly string[]; extra?: typeof OPENAI_EXTRA };
/**
 * What OpenAI's models can cost over their list price, as OpenRouter lists it (2026-12-25): input written to the
 * cache, and a call with more input than `longOver` tokens, all of it. `max_price` isn't documented to count either.
 */
const OPENAI_EXTRA = { cacheWrite: 1.25, longOver: 272_000, longPrompt: 2, longCompletion: 1.5 };
const HAIKU_EXTRA = { cacheWrite: 1.25, longOver: 100_000, longPrompt: 5, longCompletion: 5 };
/** The longest input any of these models takes: the upstream refuses more. */
const MAX_CONTEXT_TOKENS = 1_050_000;
const FALLBACK_MODELS: Record<string, FallbackPrices> = {
  "deepseek-v4.1-flash-1214": { model: "deepseek/deepseek-v4.1-flash-1214", prompt: 0.15, completion: 0.6, hosts: ["pearl-research/fp4", "wafer/us", "inferact-vllm"] },
  "deepseek-v4.1-flash": { model: "deepseek/deepseek-v4.1-flash-1017", prompt: 0.15, completion: 0.6, hosts: ["cohere/fp8", "modelrun/fp4", "tenstorrent/fp8", "sail-research/fp4", "pearl-research/fp4"] },
  "glm-5.3-flash": { model: "z-ai/glm-5.3-flash", prompt: 0.15, completion: 0.5 },
  "muse-ember-1.1": { model: "meta/muse-ember-1.1", prompt: 0.08, completion: 0.40 },
  // Cover peak prices (01:00–15:00 UTC). :floor still picks the cheaper off-peak rates when available.
  "minimax-m3.1-flash": { model: "minimax/minimax-m3.1-flash", prompt: 0.16, completion: 0.65 },
  "gpt-6-luna": { model: "openai/gpt-6-luna", prompt: 0.12, completion: 0.55, extra: OPENAI_EXTRA },
  "claude-haiku-5-5": { model: "anthropic/claude-haiku-5.5", prompt: 0.12, completion: 0.55, maxInputTokens: 80_000, extra: HAIKU_EXTRA },
  "particle-1": { model: "particle-ai/particle-1", prompt: 0.08, completion: 0.55 },
  "gpt-6.1-terra": { model: "openai/gpt-6.1-terra", prompt: 1, completion: 5, extra: OPENAI_EXTRA },
  "gpt-6.2-sol": { model: "openai/gpt-6.2-sol", prompt: 2, completion: 10, extra: OPENAI_EXTRA },
};

/** Whether DAEX's own key has a host for the model. */
export const servedOnOwnKey = (alias: string): boolean => FALLBACK_MODELS[alias] !== undefined;

/**
 * How OpenRouter picks the host past an alias's own `hosts`, as a model id
 * suffix: `:floor`, the lowest price first (flex tiers included), the next cheapest when one is down.
 */
const FALLBACK_ROUTING = ":floor";

const FALLBACK_BASE = "https://openrouter.ai/api/v1";
/** The largest request the fallback takes, in bytes as sent. A larger call gets the answer it gets without the fallback. */
const FALLBACK_MAX_REQUEST_BYTES = 1024 * 1024;
/** The same for a model that reads images here: a chat sends its earlier screenshots again with each call. */
const OWN_KEY_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** For a call's estimate: the tokens of a usual answer. */
const USUAL_ANSWER_TOKENS = 8_000;
/**
 * A chat the fallback served stays on it this long from the start of its
 * present stretch (its first fallback call since the last stretch ended),
 * while there is room; then its next call tries Gravity first, and only a new
 * call Gravity can't answer starts a new stretch.
 */
export const FALLBACK_STICKY_MS = 10 * 60_000;
/**
 * OpenRouter's record of a stopped answer is ready 10 to 60 seconds after it
 * (measured 2026-12-15). One still missing after this long was never billed.
 */
const RECORD_WAIT_MS = 10 * 60_000;
/** Records one tick of the minute cron reads. */
const RECORDS_PER_TICK = 50;
const RECORD_TIMEOUT_MS = 5_000;
/** After the upstream refused DAEX's key or its credit, calls skip the fallback this long. */
const KEY_REFUSED_PAUSE_MS = 15 * 60_000;
const KEY_REFUSED_AT = "free_models_fallback_refused_at";
/** The request fields the fallback passes on; anything else the client sent stays here. */
const PASSED_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "top_k", "min_p", "stop", "seed",
  "frequency_penalty", "presence_penalty", "repetition_penalty", "response_format", "reasoning_effort", "include_reasoning",
] as const;

/**
 * Whether DAEX's own key may take calls: the switch at `on` or `only`
 * (`fallbackMode`), and the key not refused in the last `KEY_REFUSED_PAUSE_MS`.
 * Still true on a day whose hard limit is reached: the models stay listed, and
 * `holdAllowance` refuses each call with that reason, so the person reads a
 * sentence and not "no such model".
 */
export async function ownKeyTakesCalls(env: GravityEnv, now: number, settings: CloudSettings): Promise<boolean> {
  return fallbackMode(env, settings) !== "off" && now - (await readTimeSetting(env, KEY_REFUSED_AT)) >= KEY_REFUSED_PAUSE_MS;
}

/* ---- Gravity's health, shared by every isolate (`cloud_settings`) ---- */

/** Failures in a row, with no answer between them, that pause Gravity. */
const GRAVITY_PAUSE_AFTER = 3;
/** The pause: calls that may use DAEX's key go there first this long, so a chat doesn't wait on a Gravity that is down. */
const GRAVITY_PAUSE_MS = 60_000;
const GRAVITY_STREAK = "free_models_gravity_streak";
/** How close together failures count as one streak, and as one outage (`reportOutage`). */
const GRAVITY_FAILURE_WINDOW_MS = 5 * 60_000;

export type GravityStreakRow = { value: string; updated_at: number };

export function gravityStreakStatement(env: GravityEnv): D1PreparedStatement {
  return env.DB.prepare("select value, updated_at from cloud_settings where key = ?").bind(GRAVITY_STREAK);
}

export function isGravityStreakPaused(streak: GravityStreakRow | null | undefined, now: number): boolean {
  return streak != null && Number(streak.value) >= GRAVITY_PAUSE_AFTER && now - streak.updated_at < GRAVITY_PAUSE_MS;
}

/** Whether DAEX's key goes first now: Gravity failed `GRAVITY_PAUSE_AFTER` times or more in a row, the last time under `GRAVITY_PAUSE_MS` ago. */
export async function gravityPaused(env: GravityEnv, now: number): Promise<boolean> {
  const streak = await gravityStreakStatement(env).first<GravityStreakRow>();
  return isGravityStreakPaused(streak, now);
}

/**
 * Gravity was down for a call: a 5xx, no answer, a stream that never started
 * (`down`), or a limit of its own. Always logged. The third `down` in a row
 * pauses Gravity, and after a pause the first one pauses it again. Sentry
 * hears of an outage (`reportOutage`), never of each call.
 */
/** Last same-isolate Gravity `down` failure timestamp per D1 binding so in-flight successes always clear overlapping streaks. */
const localGravityFailureAt = new WeakMap<D1Database, number>();

export function hasLocalGravityFailureSince(db: D1Database, sinceMs: number): boolean {
  const at = localGravityFailureAt.get(db);
  return at != null && at >= sinceMs;
}

export async function noteGravityFailure(env: GravityEnv, event: string, meta: Record<string, unknown>, down: boolean, now: number): Promise<void> {
  if (down) localGravityFailureAt.set(env.DB, Date.now());
  logCloud(event, meta);
  const [streak] = await Promise.all([
    down ? countInSettings(env, GRAVITY_STREAK, now, GRAVITY_FAILURE_WINDOW_MS) : 0,
    reportOutage(env, event, { ...meta, provider: "gravity" }, now, { key: "free_models_gravity", windowMs: GRAVITY_FAILURE_WINDOW_MS }),
  ]);
  if (streak >= GRAVITY_PAUSE_AFTER) logCloud("cloud.free_models.gravity_paused", { streak, seconds: GRAVITY_PAUSE_MS / 1000 });
}

/** Statement deleting any active Gravity failure streak row (for inclusion in existing post-call write batches). */
export function clearGravityStreakStatement(env: GravityEnv): D1PreparedStatement {
  localGravityFailureAt.delete(env.DB);
  return env.DB.prepare("delete from cloud_settings where key = ?").bind(GRAVITY_STREAK);
}

/** Gravity answered a call: the streak is over, and a pause with it. Writes nothing while there is none. */
export async function noteGravityAnswered(env: GravityEnv): Promise<void> {
  await clearGravityStreakStatement(env).run();
}

const keySet = (env: GravityEnv): boolean => Boolean(env.OPENROUTER_FREE_MODELS_KEY?.trim());

/** For the owner page: the deploy variable's ceiling, or `off (no key)` with no key. */
export function fallbackCeilingLabel(env: GravityEnv): string {
  return keySet(env) ? env.FREE_MODELS_FALLBACK?.trim().toLowerCase() || "off" : "off (no key)";
}

/** What tokens of the model cost at the highest price they can get. */
const highestMicros = (prices: FallbackPrices, inputTokens: number, outputTokens: number): number => {
  const { cacheWrite, longOver, longPrompt, longCompletion } = prices.extra ?? { cacheWrite: 1, longOver: Infinity, longPrompt: 1, longCompletion: 1 };
  const long = inputTokens > longOver;
  return Math.ceil(inputTokens * prices.prompt * cacheWrite * (long ? longPrompt : 1) + outputTokens * prices.completion * (long ? longCompletion : 1));
};

/** Conservative per-image token estimate applied only to concurrent (`most`) holds so parallel image bursts cannot overshoot the account bar. */
const CONCURRENT_IMAGE_TOKENS = 8_000;

/**
 * What a call may cost, in micros, held before it goes: its text at
 * `BYTES_PER_TOKEN` and its images, at the price ceiling with nothing cached,
 * and a usual answer, or the longest it may write. The longest is many times
 * a usual one: holding it for a call alone would refuse people with a third
 * of their day left, so it is held only beside other running calls
 * (`holdAllowance`). The settle corrects it either way. `ceiling` is what no
 * bill for the call can pass, for the day of every account together: every
 * byte a token, every image the largest, at the highest price its size can get.
 */
function estimateMicros(prices: FallbackPrices, sent: { inputTokens: number; maxInputTokens: number; maxTokens: number; imageCount: number }): HoldCost {
  const { longOver, longPrompt, longCompletion } = prices.extra ?? { longOver: Infinity, longPrompt: 1, longCompletion: 1 };
  const usualInput = Math.min(MAX_CONTEXT_TOKENS, sent.inputTokens);
  const longUsual = usualInput > longOver;
  const usual = Math.ceil(
    usualInput * prices.prompt * (longUsual ? longPrompt : 1)
    + Math.min(sent.maxTokens, USUAL_ANSWER_TOKENS) * prices.completion * (longUsual ? longCompletion : 1),
  );
  const concurrentInput = Math.min(MAX_CONTEXT_TOKENS, sent.inputTokens + sent.imageCount * (CONCURRENT_IMAGE_TOKENS - IMAGE_TOKENS));
  return {
    usual,
    most: highestMicros(prices, concurrentInput, sent.maxTokens),
    // Compaction checks the estimate. The fleet must cover input that tokenizes above it.
    ceiling: highestMicros(prices, Math.min(sent.maxInputTokens, MAX_CONTEXT_TOKENS), sent.maxTokens),
  };
}

/** The call ended: its hold becomes `realMicros`. The owner hears once a day when every account together passed the amount set. */
async function settleFallback(env: GravityEnv, hold: AllowanceHold, alias: string, realMicros: number, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const all = await settleHold(env, hold, alias, realMicros, settings, now, waitUntil);
  const warnAt = usdMicros(settings.free_models_fallback_daily_usd);
  if (all >= warnAt) await alertSpend(env, hold.day, all, warnAt, usdMicros(settings.free_models_fallback_hard_daily_usd), now, waitUntil);
}

/** The upstream's id of an answer, to read its cost later (`settleStoppedCalls`). */
const generationIdOf = (answer: Response): string | null => {
  const id = answer.headers.get("x-generation-id");
  return id && /^[\w-]{1,120}$/.test(id) ? id : null;
};

/** What the upstream billed for an answer, in micros; null: it has no record of it (yet). Throws when it couldn't say. */
async function billedMicros(env: GravityEnv, generationId: string | null): Promise<number | null> {
  if (!generationId) throw new Error("the answer named no record");
  const answer = await fetch(`${FALLBACK_BASE}/generation?id=${encodeURIComponent(generationId)}`, {
    headers: { authorization: `Bearer ${env.OPENROUTER_FREE_MODELS_KEY!.trim()}`, accept: "application/json" },
    signal: AbortSignal.timeout(RECORD_TIMEOUT_MS),
  });
  if (answer.status === 404) return null;
  const cost = answer.ok ? ((await answer.json()) as { data?: { total_cost?: unknown } }).data?.total_cost : undefined;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new Error(`record answered ${answer.status} with no cost`);
  return costMicros(cost);
}

/**
 * The minute cron: each answer that ended without its cost, settled to what
 * the upstream billed for it. With no record after `RECORD_WAIT_MS` it was
 * never billed, and costs nothing. While the upstream can't say, the bill is
 * unknown and not small: the hold keeps its whole room in that day of every
 * account, and is read again each minute until the day is over. Only then does
 * it count at its guess.
 */
export async function settleStoppedCalls(env: GravityEnv, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (!keySet(env)) return;
  const parked = await takeParkedHolds(env, now, RECORDS_PER_TICK);
  if (!parked.length) return;
  const settings = await readCloudSettings(env);
  let unread = 0;
  await Promise.all(parked.map(async (hold) => {
    const waited = now - hold.stoppedAt >= RECORD_WAIT_MS;
    let micros: number | null;
    try {
      micros = (await billedMicros(env, hold.generationId)) ?? (waited ? 0 : null);
    } catch {
      if (!waited) return;
      unread += 1;
      if (hold.day === utcDay(now)) return;
      micros = hold.micros;
    }
    if (micros !== null) await settleFallback(env, hold, hold.alias, micros, settings, now, waitUntil);
  }));
  if (!unread) return;
  logCloud("cloud.free_models.record_unread", { holds: unread });
  await reportOutage(env, "cloud.free_models.record_unread", { holds: unread, provider: "openrouter" }, now, { key: "free_models_records", windowMs: RECORD_WAIT_MS });
}

const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;

/** One email per day and amount: a raised amount alerts again. The hard limit stops calls (`alertHardCap`), never this. */
async function alertSpend(env: GravityEnv, day: string, micros: number, warnMicros: number, hardMicros: number, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  await sendOwnerAlert(env, {
    key: `free_models_fallback_spend:${day}:${warnMicros}`,
    kind: "free_models_fallback_spend",
    userId: null,
    subject: `DAEX Free Models: DAEX's own key spent ${dollars(warnMicros)} today`,
    reason: `Every account together passed the amount set in \`free_models_fallback_daily_usd\`. Nobody is stopped yet: calls on DAEX's own key stop for the day at ${dollars(hardMicros)} (\`free_models_fallback_hard_daily_usd\`). Check the OpenRouter balance.`,
    counts: { Day: day, Spent: dollars(micros), "Warn at": dollars(warnMicros), "Stops at": dollars(hardMicros) },
    step: "fallback_spend_warn",
    safetyExtra: { spendMicros: micros, operation: "free_models" },
    sentryTags: { surface: "free_models", alert: "fallback_spend_warn" },
  }, now, waitUntil);
}

/** The day's hard limit refused a call: one email per day and amount, so a raised limit alerts again when it is reached. */
async function alertHardCap(env: GravityEnv, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const day = utcDay(now);
  const cap = usdMicros(settings.free_models_fallback_hard_daily_usd);
  const higher = CLOUD_SETTINGS.free_models_fallback_hard_daily_usd.filter((usd) => usdMicros(usd) > cap);
  await sendOwnerAlert(env, {
    key: `free_models_fallback_hard_cap:${day}:${cap}`,
    kind: "free_models_fallback_hard_cap",
    userId: null,
    subject: `DAEX Free Models: DAEX's own key reached its ${dollars(cap)} limit for today`,
    reason: "What is left of `free_models_fallback_hard_daily_usd` today can't cover the most the next call could cost. Until midnight UTC a call goes on DAEX's own key only if it is short enough to fit: models that require this key are refused with a sentence, and Gravity's models go on at Gravity.",
    counts: {
      Day: day,
      Limit: dollars(cap),
      ...(higher.length ? { "Raise it": `node apps/account-directory/scripts/cloud-owner.mjs settings free_models_fallback_hard_daily_usd <${higher.join("|")}>` } : {}),
    },
    step: "fallback_hard_cap",
    safetyExtra: { spendMicros: cap, operation: "free_models" },
    sentryTags: { surface: "free_models", alert: "fallback_hard_cap" },
  }, now, waitUntil);
}

async function alertFallbackRefused(env: GravityEnv, status: number, code: string, now: number, waitUntil: CloudWaitUntil, paused: boolean): Promise<void> {
  await sendOwnerAlert(env, {
    key: `free_models_fallback_key:${utcDay(now)}:${status}`,
    kind: "free_models_fallback_key",
    userId: null,
    subject: status === 402
      ? "DAEX Free Models: the paid fallback is out of credit"
      : "DAEX Free Models: the paid fallback's key was refused",
    reason: paused
      ? `OpenRouter answered ${status}${code ? ` (${code})` : ""} to DAEX's key. Calls Gravity can't answer get Gravity's answer again, and the models only this key runs don't answer; the key is tried again after ${KEY_REFUSED_PAUSE_MS / 60_000} minutes.`
      : `OpenRouter answered ${status}${code ? ` (${code})` : ""} with a Retry-After header to DAEX's key. Check the OpenRouter credit balance and daily key budget immediately.`,
    counts: { Status: status },
  }, now, waitUntil);
}

/**
 * The upstream refused DAEX's key or its credit: Sentry, one owner email a
 * day per status, and the fallback is skipped for `KEY_REFUSED_PAUSE_MS`.
 */
async function noteFallbackRefused(env: GravityEnv, status: number, code: string, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  reportCloudFailure("cloud.free_models.fallback_refused", { status, code: code || `http_${status}` });
  await writeSetting(env, KEY_REFUSED_AT, String(now), now);
  await alertFallbackRefused(env, status, code, now, waitUntil, true);
}

/**
 * The call as DAEX's own key sends it, or null when it can't go (an alias it
 * doesn't serve, content the model doesn't read here unless
 * `attachmentsAsNotes`, a request past the size limit). Only the listed
 * fields pass, and of the tools only the client's own: OpenRouter would run its
 * server tools (a web search, an image, another model) at DAEX's cost, past any
 * estimate. The output limit is held to the alias's and always sent; hosts
 * that keep or train on prompts are refused, and no host above the price
 * ceiling is used. Nothing of the account or the person goes: `sessionId` is
 * the chat's scrambled id, which keeps the chat on one host so its earlier
 * messages are read from that host's cache.
 */
function fallbackRequest(
  body: Record<string, unknown>,
  model: AdeFreeModel,
  prices: FallbackPrices,
  how: { only: boolean; attachmentsAsNotes: boolean; images: boolean; sessionId: string },
): { kind: "ok"; json: string; inputTokens: number; maxInputTokens: number; imageCount: number; stream: boolean; maxTokens: number } | { kind: "too_large" } | null {
  const readable = textOnly(body.messages) || (how.images && imagesOnly(body.messages));
  const messages = readable ? body.messages : how.attachmentsAsNotes ? withAttachmentNotes(body.messages, how.images) : null;
  if (!messages) return null;
  const out: Record<string, unknown> = {};
  for (const field of PASSED_FIELDS) if (body[field] !== undefined) out[field] = body[field];
  out.messages = messages;
  if (Array.isArray(out.tools)) out.tools = out.tools.filter((tool) => (tool as { type?: unknown } | null)?.type === "function");
  const reasoning = body.reasoning && typeof body.reasoning === "object" ? (body.reasoning as Record<string, unknown>).effort : undefined;
  if (typeof reasoning === "string") out.reasoning = { effort: reasoning };
  // A model only this key runs starts at its own level, not at its maker's: that one can cost several times as much.
  else if (how.only && out.reasoning_effort === undefined) out.reasoning_effort = model.defaultReasoningEffort;
  const asked = [body.max_completion_tokens, body.max_tokens].find((value) => typeof value === "number" && Number.isFinite(value)) as number | undefined;
  const maxTokens = Math.min(model.maxOutputTokens, Math.max(1, Math.floor(asked ?? model.maxOutputTokens)));
  out.max_tokens = maxTokens;
  const stream = body.stream === true;
  out.stream = stream;
  if (stream) out.stream_options = { include_usage: true };
  out.model = `${prices.model}${FALLBACK_ROUTING}`;
  out.session_id = how.sessionId;
  out.provider = { data_collection: "deny", max_price: { prompt: prices.prompt, completion: prices.completion }, ...(prices.hosts ? { order: prices.hosts } : {}) };
  const json = JSON.stringify(out);
  const bytes = new TextEncoder().encode(json).byteLength;
  const attached = attachmentSize(messages);
  // The 8 MB own-key allowance covers base64 screenshots only; non-attachment text always stays within the 1 MB cap.
  const hasImages = how.images && attached.count > 0;
  if (bytes > (hasImages ? OWN_KEY_MAX_REQUEST_BYTES : FALLBACK_MAX_REQUEST_BYTES)) return { kind: "too_large" };
  if (bytes - attached.bytes > FALLBACK_MAX_REQUEST_BYTES) return { kind: "too_large" };
  return { kind: "ok", json, inputTokens: estimatedInputTokens(bytes, messages, attached), maxInputTokens: maxInputTokens(bytes, messages, attached), imageCount: attached.count, stream, maxTokens };
}

/** The fallback's chat completions endpoint and headers. */
function fallbackFetch(env: GravityEnv, json: string, stream: boolean, signal: AbortSignal | undefined): Promise<Response> {
  return fetch(`${FALLBACK_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENROUTER_FREE_MODELS_KEY!.trim()}`,
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
    },
    body: json,
    signal,
  });
}

/** A cost the upstream states in dollars, in micros, rounded up. */
const costMicros = (usd: number): number => Math.ceil(Math.round(usd * 1e9) / 1_000);

/**
 * A call's real cost in micros: the cost the upstream reported in its usage
 * (`usage.cost`, dollars), or with none its tokens at the highest price they
 * can get. With no usage at all (a stream stopped or broken), a guess until
 * the upstream's record says more (`settleStoppedCalls`): the request's
 * estimated input tokens and the answer's text bytes (a stream's content,
 * reasoning and tool calls; a plain answer's whole body) as tokens.
 */
function realCostMicros(prices: FallbackPrices, usage: Record<string, unknown> | null, sent: { inputTokens: number; answerBytes: number }): number {
  if (usage && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) return costMicros(usage.cost);
  if (usage) {
    reportCloudFailure("cloud.free_models.cost_missing", { model: prices.model });
    return highestMicros(prices, tokenCount(usage.prompt_tokens ?? usage.input_tokens), tokenCount(usage.completion_tokens ?? usage.output_tokens));
  }
  return Math.ceil(sent.inputTokens * prices.prompt + (sent.answerBytes / BYTES_PER_TOKEN) * prices.completion);
}

/** The upstream's key or credit refused (`noteFallbackRefused`); a 402 with a wait is its own short limit, not the credit. */
function keyRefused(status: number, headers: Headers): boolean {
  return status === 401 || (status === 402 && !headers.get("retry-after"));
}

/** Lines for the owner's daily report: the daily bar, then the day's spend on DAEX's own key, calls, accounts and the accounts that spent the most, and the UTC month's spend so far. */
export async function fallbackReportLines(env: GravityEnv, day: string): Promise<string[]> {
  const settings = await readCloudSettings(env);
  const mode = fallbackMode(env, settings);
  const [all, accounts, top, month] = await Promise.all([
    env.DB.prepare("select micros, calls from cloud_free_model_spend where day = ? and user_id = ?").bind(day, ALL).first<{ micros: number; calls: number }>(),
    env.DB.prepare("select count(*) as total from cloud_free_model_spend where day = ? and user_id <> ? and calls > 0").bind(day, ALL).first<{ total: number }>(),
    env.DB.prepare("select user_id, micros, calls from cloud_free_model_spend where day = ? and user_id <> ? and micros > 0 order by micros desc limit 5")
      .bind(day, ALL).all<{ user_id: string; micros: number; calls: number }>(),
    env.DB.prepare("select coalesce(sum(micros), 0) as micros from cloud_free_model_spend where user_id = ? and day >= ? and day <= ?")
      .bind(ALL, `${day.slice(0, 7)}-01`, day).first<{ micros: number }>(),
  ]);
  const bar = await barReportLine(env, day, settings);
  if (mode === "off" && !all?.calls) return bar ? [bar] : [];
  const topLine = (top.results ?? []).map((row) => `${row.user_id} ${dollars(row.micros)} (${row.calls} calls)`).join(", ");
  return [
    ...(bar ? [bar] : []),
    `DAEX Free Models on DAEX's own key (${mode}; warns at ${dollars(usdMicros(settings.free_models_fallback_daily_usd))} a day, stops at ${dollars(usdMicros(settings.free_models_fallback_hard_daily_usd))}): `
    + `${dollars(all?.micros ?? 0)} on ${all?.calls ?? 0} calls from ${accounts?.total ?? 0} accounts${topLine ? `; most: ${topLine}` : ""}; `
    + `${dollars(month?.micros ?? 0)} this month (UTC) so far.`,
  ];
}

/** For the logs: a fallback call's outcome, never its content. */
function logFallback(outcome: string, meta: Record<string, unknown> = {}): void {
  logCloud("cloud.free_models.fallback", { outcome, ...meta });
}

/** One call on the fallback, with what it needs from `freeModels.ts` `handleChat`. */
export type FallbackCall = {
  env: GravityEnv;
  userId: string;
  chatId: string;
  body: Record<string, unknown>;
  model: AdeFreeModel;
  settings: CloudSettings;
  now: number;
  /** The person's request: stopping it stops the call. */
  signal: AbortSignal | undefined;
  /**
   * What Gravity did with the call, which the model never got. `untried`: the fallback goes first (the switch
   * at `only`, a chat inside its stretch, or Gravity paused). `busy`: Gravity's capacity or DAEX's minute for it; a call with
   * an attachment waits for Gravity, which reads it. `failed`: still uncovered, unreachable, slow to
   * start, the account's day there used up, or a refusal `gravityFailed` names; its attachments go as notes.
   * `never`: Gravity doesn't host the model, so this is its only upstream.
   */
  gravity: "untried" | "busy" | "failed" | "never";
  /** The chat's scrambled id (`gravitySessionId`). */
  sessionId: string;
  /** Asked right before the call goes: the refusal when the person's yes ended meanwhile, else null. */
  stopped: () => Promise<Response | null>;
  /** Counts the call (meter, days, the chat's row), once the fallback answered; a no-op when Gravity counted it. */
  count: () => Promise<void>;
  /** The call's tokens, counted as any call's. */
  recordTokens: (usage: Record<string, unknown>) => Promise<void>;
  /** Work after the answer (give-backs, the settle, owner alerts): `waitUntil`, or awaited with none. */
  keep: (work: Promise<unknown>) => Promise<unknown>;
  /** Refreshes chat-scoped liveness while a long stream stays open. */
  onActivity?: () => void;
};

/**
 * What the fallback did with a call: its answer; the person stopped it
 * (`cancelled`); its plain answer was lost after the call was counted
 * (`unavailable`); or, after Gravity couldn't answer the call, a refusal
 * of the request itself (400, 413, 422) for the person, or any refusal when
 * this is the model's only upstream. Null: it couldn't take the call.
 * `no_room`: a limit on DAEX's own key is spent, or held by running calls (`HoldRefusal`).
 */
export type FallbackResult =
  | { kind: "answer"; response: Response }
  | { kind: "context_exceeded" }
  | { kind: "cancelled" }
  | { kind: "unavailable" }
  | { kind: "refused"; refusal: UpstreamRefusal }
  | { kind: "no_room"; refusal: HoldRefusal }
  | null;

/**
 * The call on the paid fallback: its answer, or null when the fallback can't
 * take it (an alias it doesn't serve, a call it doesn't take, no room, its
 * key refused, its upstream busy, down, or refusing the call), which leaves
 * the call the answer it gets without the fallback. Tried first, any refusal
 * is null, so the call goes on to Gravity. After Gravity couldn't answer
 * it, only a refusal of the request itself (400, 413, 422) is the person's
 * answer. A call that wasn't answered is never counted. Its hold goes back
 * when no work was done (a refusal, or a stream that broke before its answer
 * began) and stays, to count as spent, when a plain call's answer was lost,
 * or when the upstream answered and the call could not be counted.
 */
export async function callFallback(call: FallbackCall): Promise<FallbackResult> {
  const { env, model, now } = call;
  // The one way work waits past the answer, for the alerts too.
  const defer: CloudWaitUntil = (work) => {
    void call.keep(work);
  };
  const prices = FALLBACK_MODELS[model.alias];
  const only = call.gravity === "never";
  const sent = prices
    ? fallbackRequest(call.body, model, prices, { only, attachmentsAsNotes: only || call.gravity === "failed", images: only && model.capabilities.vision, sessionId: call.sessionId })
    : null;
  if (!prices || !sent) return null;
  // When no Gravity route exists, oversized requests should tell the client to compact instead of reporting an outage.
  if (sent.kind === "too_large") return only ? { kind: "context_exceeded" } : null;
  // Ask OpenCode to compact before reserving funds or contacting the host (and prevent tiny-image arrays from overflowing context).
  if (sent.inputTokens > (prices.maxInputTokens ?? MAX_CONTEXT_TOKENS)) return { kind: "context_exceeded" };
  const hold = await holdAllowance(env, call.userId, estimateMicros(prices, sent), call.settings, now);
  if (!isHold(hold)) {
    logFallback("no_room", { limit: hold.limit, spent: hold.spent });
    if (hold.limit === "fleet" && hold.spent) await call.keep(alertHardCap(env, call.settings, now, defer));
    return { kind: "no_room", refusal: hold };
  }
  const stopped = await call.stopped();
  if (stopped) {
    await call.keep(releaseHold(env, hold));
    return { kind: "answer", response: stopped };
  }
  if (call.signal?.aborted) {
    await call.keep(releaseHold(env, hold));
    return { kind: "cancelled" };
  }
  let answer: Response;
  try {
    answer = await fallbackFetch(env, sent.json, sent.stream, call.signal);
  } catch (error) {
    // A stream's headers come before its work: one that broke here did nothing, and the hold goes back.
    // A plain call may have done its work before its answer was lost: forfeit at full ceiling so the
    // account's bar bears the same hold as the fleet cap.
    if (sent.stream) await call.keep(releaseHold(env, hold));
    else await call.keep(forfeitHold(env, hold, now));
    if (call.signal?.aborted) return { kind: "cancelled" };
    reportCloudFailure("cloud.free_models.fallback_unreachable", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
  if (!answer.ok) {
    // Refused before any work: nothing was spent.
    await call.keep(releaseHold(env, hold));
    const refused = await readRefusal(answer);
    logFallback("refused", { status: refused.status, code: refused.code, gravity: call.gravity });
    // DAEX's key or credit refused: the owner's to fix, never the end of the person's turn.
    if (keyRefused(refused.status, answer.headers)) {
      await call.keep(noteFallbackRefused(env, refused.status, refused.code, now, defer));
      return null;
    }
    // Even when OpenRouter attaches Retry-After to a 402 (e.g. partial credit exhaustion on a large
    // max_tokens reservation), still send the once-per-day owner credit alert email.
    if (refused.status === 402) {
      await call.keep(alertFallbackRefused(env, refused.status, refused.code, now, defer, false));
    }
    if (only) return { kind: "refused", refusal: refused };
    if (call.gravity !== "untried" && (refused.status === 400 || refused.status === 413 || refused.status === 422)) return { kind: "refused", refusal: refused };
    return null;
  }
  const generationId = generationIdOf(answer);
  try {
    await call.count();
  } catch (error) {
    // The upstream already answered: park if a generation record exists so the minute cron settles to
    // real cost and releases the ceiling hold; otherwise forfeit at ceiling on the account's bar.
    await answer.body?.cancel().catch(() => undefined);
    const settleLater = generationId
      ? parkHold(env, hold, model.alias, generationId, realCostMicros(prices, null, { inputTokens: sent.inputTokens, answerBytes: 0 }), Date.now())
      : forfeitHold(env, hold, now);
    await call.keep(settleLater.catch((parkError: unknown) => {
      reportCloudFailure("cloud.free_models.settle_failed", { message: parkError instanceof Error ? parkError.message : "unknown" });
    }));
    throw error;
  }
  // A new stretch starts only when none is running: the window counts from its first call, never its last.
  // The call is counted and its answer is paid for: a failed write here never costs the person the answer.
  if (!only) await env.DB.prepare(`
    update cloud_free_model_chats set fallback_requests = fallback_requests + 1,
      fallback_since = case when fallback_since is null or fallback_since < ? then ? else fallback_since end
    where user_id = ? and chat_id = ?
  `).bind(now - FALLBACK_STICKY_MS, now, call.userId, call.chatId).run().catch((error: unknown) => {
    reportCloudFailure("cloud.free_models.fallback_stretch_failed", { message: error instanceof Error ? error.message : "unknown" });
  });
  // The hold becomes the call's real cost, and its tokens count as any call's. An answer that ended without its
  // cost waits for the upstream's record of it. Its usage never rides on the chat's next card: that is Gravity's
  // own calls' usage only.
  const ended = (usage: Record<string, unknown> | null, answerBytes: number) => call.keep((async () => {
    const micros = realCostMicros(prices, usage, { inputTokens: sent.inputTokens, answerBytes });
    await (!usage
      ? parkHold(env, hold, model.alias, generationId, micros, Date.now())
      : settleFallback(env, hold, model.alias, micros, call.settings, Date.now(), defer))
      .catch((error: unknown) => {
        // The hold stays, and counts as spent at its estimate.
        reportCloudFailure("cloud.free_models.settle_failed", { message: error instanceof Error ? error.message : "unknown" });
      });
    if (usage) await call.recordTokens(usage);
  })());
  const { headers, streams } = relayHeaders(answer);
  if (streams) return { kind: "answer", response: new Response(watchedStream(answer.body!, fallbackAnswerReader(), (read) => ended(read.usage, read.textBytes), call.onActivity), { status: answer.status, headers }) };
  let text: string;
  try {
    text = await answer.text();
  } catch (error) {
    // The work was done and its answer lost: it waits for the upstream's record, or with none forfeits at
    // ceiling on the account's bar so it matches the fleet hold. The person stopped it, or hears it failed.
    if (generationId) await ended(null, 0);
    else await call.keep(forfeitHold(env, hold, now));
    if (call.signal?.aborted) return { kind: "cancelled" };
    reportCloudFailure("cloud.free_models.fallback_body_failed", { message: error instanceof Error ? error.message : "unknown" });
    return { kind: "unavailable" };
  }
  const relayed = relayPlain(text, answer.status, headers);
  await ended(relayed.usage, new TextEncoder().encode(text).byteLength);
  return { kind: "answer", response: relayed.response };
}
