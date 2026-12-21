import type { AdeFreeModel } from "../../../desktop/src/shared/adeFreeModels";
import type { CloudWaitUntil } from "./analytics";
import { sendOwnerAlert } from "./blocks";
import { barLimitMicros, barReportLine, holdAllowance, parkHold, parkedHolds, releaseHold, settleHold, usdMicros, type AllowanceHold } from "./freeModelsBar";
import { ALL, type GravityEnv } from "./gravity";
import { utcDay } from "./plans";
import { type CloudSettings } from "./settings";
import { fallbackMode } from "./sponsoredSwitch";
export { fallbackMode };
import { readCloudSettings } from "./settings";
import { claimEvery, countInSettings, logCloud, readTimeSetting, reportCloudFailure, sendCloudFailure, writeSetting } from "./store";
import { fallbackAnswerReader, readRefusal, relayHeaders, relayPlain, tokenCount, watchedStream, type UpstreamRefusal } from "./freeModelsStream";
import { BYTES_PER_TOKEN, estimatedInputTokens, imagesOnly, textOnly, withAttachmentNotes } from "./freeModelsContent";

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
 * work may have been done). There is no limit for every account together: the owner
 * gets one email a day when that passes `free_models_fallback_daily_usd`.
 */

/**
 * Each alias on the fallback: OpenRouter's model id, and the highest price
 * per million tokens a host may charge (`provider.max_price`, dollars). The
 * ceiling also sets the call's worst case, and prices a call whose answer
 * carries no cost. An alias that isn't listed never comes here: a model
 * Gravity hosts gets the answer it gets without it, and one Gravity doesn't
 * host either is offered to nobody (Muse Ember 1.1, until OpenRouter lists a
 * paid version: its row here is all it takes, no app release).
 *
 * `hosts` go first, in order; the rest follow by `FALLBACK_ROUTING`. That
 * sorts by list price alone, and an agent's steps are mostly cached input:
 * the host with the lowest list price gives little or no discount on it.
 * Measured 2026-12-15 on an 8-step turn of 25K tokens: DeepSeek 1017 $0.0033
 * by list price, $0.0015 to $0.0020 on these; 1214 $0.0062 and $0.0018. GLM's
 * lowest list price was also its cheapest turn.
 */
type FallbackPrices = { model: string; prompt: number; completion: number; hosts?: readonly string[] };
const FALLBACK_MODELS: Record<string, FallbackPrices> = {
  "deepseek-v4.1-flash-1214": { model: "deepseek/deepseek-v4.1-flash-1214", prompt: 0.15, completion: 0.6, hosts: ["pearl-research/fp4", "wafer/us", "inferact-vllm"] },
  "deepseek-v4.1-flash": { model: "deepseek/deepseek-v4.1-flash-1017", prompt: 0.15, completion: 0.6, hosts: ["cohere/fp8", "modelrun/fp4", "tenstorrent/fp8", "sail-research/fp4", "pearl-research/fp4"] },
  "glm-5.3-flash": { model: "z-ai/glm-5.3-flash", prompt: 0.15, completion: 0.5 },
  "gpt-6.1-terra": { model: "openai/gpt-6.1-terra", prompt: 1, completion: 5 },
  "gpt-6.2-sol": { model: "openai/gpt-6.2-sol", prompt: 2, completion: 10 },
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

export type FallbackLimits = { accountMicros: number; settings: CloudSettings };

/**
 * The account's limit while DAEX's own key may take calls (the switch at `on`
 * or `only`), or null while it is off (`fallbackMode`) or the key was refused
 * in the last `KEY_REFUSED_PAUSE_MS`.
 */
export async function fallbackLimits(env: GravityEnv, now: number, settings: CloudSettings): Promise<FallbackLimits | null> {
  if (fallbackMode(env, settings) === "off") return null;
  if (now - (await readTimeSetting(env, KEY_REFUSED_AT)) < KEY_REFUSED_PAUSE_MS) return null;
  return { accountMicros: barLimitMicros(settings), settings };
}

/* ---- Gravity's health, shared by every isolate (`cloud_settings`) ---- */

/** Failures in a row, with no answer between them, that pause Gravity. */
const GRAVITY_PAUSE_AFTER = 3;
/** The pause: calls that may use DAEX's key go there first this long, so a chat doesn't wait on a Gravity that is down. */
const GRAVITY_PAUSE_MS = 60_000;
const GRAVITY_PAUSED_AT = "free_models_gravity_paused_at";
const GRAVITY_STREAK = "free_models_gravity_streak";
/** The owner hears of an outage, not of a blip the fallback covered: this many failures within the window, at most one alert each `GRAVITY_ALERT_EVERY_MS`. */
const GRAVITY_ALERT_FAILURES = 5;
const GRAVITY_ALERT_WINDOW_MS = 5 * 60_000;
const GRAVITY_ALERT_EVERY_MS = 30 * 60_000;
const GRAVITY_FAILURES = "free_models_gravity_failures";
const GRAVITY_ALERT_AT = "free_models_gravity_alert_at";

/** `paused`: DAEX's key goes first now. `failing`: Gravity's last call failed, so its next answer ends the streak (`noteGravityAnswered`). */
export type GravityHealth = { paused: boolean; failing: boolean };

export async function readGravityHealth(env: GravityEnv, now: number): Promise<GravityHealth> {
  const rows = await env.DB.prepare("select key, value from cloud_settings where key in (?, ?)")
    .bind(GRAVITY_PAUSED_AT, GRAVITY_STREAK).all<{ key: string; value: string }>();
  const valueOf = (key: string): number => Number((rows.results ?? []).find((row) => row.key === key)?.value ?? 0);
  return { paused: now - valueOf(GRAVITY_PAUSED_AT) < GRAVITY_PAUSE_MS, failing: valueOf(GRAVITY_STREAK) > 0 };
}

/**
 * Gravity was down for a call: a 5xx, no answer, a stream that never started
 * (`down`), or a limit of its own. Always logged. The third `down` in a row
 * pauses Gravity, and after a pause the first one pauses it again. Sentry
 * hears of it by rate (`GRAVITY_ALERT_FAILURES`), never once per call.
 */
export async function noteGravityFailure(env: GravityEnv, event: string, meta: Record<string, unknown>, down: boolean, now: number): Promise<void> {
  logCloud(event, meta);
  const [streak, failures] = await Promise.all([
    down ? countInSettings(env, GRAVITY_STREAK, now, { startOverAfterMs: GRAVITY_ALERT_WINDOW_MS, from: "last" }) : 0,
    countInSettings(env, GRAVITY_FAILURES, now, { startOverAfterMs: GRAVITY_ALERT_WINDOW_MS, from: "first" }),
  ]);
  if (streak >= GRAVITY_PAUSE_AFTER) {
    await writeSetting(env, GRAVITY_PAUSED_AT, String(now), now);
    logCloud("cloud.free_models.gravity_paused", { streak, seconds: GRAVITY_PAUSE_MS / 1000 });
  }
  if (failures >= GRAVITY_ALERT_FAILURES && (await claimEvery(env, GRAVITY_ALERT_AT, GRAVITY_ALERT_EVERY_MS, now))) {
    sendCloudFailure(event, { ...meta, provider: "gravity" }, "cloud", { failures, windowMinutes: GRAVITY_ALERT_WINDOW_MS / 60_000 });
  }
}

/** Gravity answered a call after a failure: the next failure starts a new streak. */
export async function noteGravityAnswered(env: GravityEnv): Promise<void> {
  await env.DB.prepare("delete from cloud_settings where key = ?").bind(GRAVITY_STREAK).run();
}

const keySet = (env: GravityEnv): boolean => Boolean(env.OPENROUTER_FREE_MODELS_KEY?.trim());

/** For the owner page: the deploy variable's ceiling, or `off (no key)` with no key. */
export function fallbackCeilingLabel(env: GravityEnv): string {
  return keySet(env) ? env.FREE_MODELS_FALLBACK?.trim().toLowerCase() || "off" : "off (no key)";
}

/**
 * What a call may cost, in micros, held before it goes: its text at
 * `BYTES_PER_TOKEN` and its images, at the price ceiling with nothing cached,
 * and a usual answer, or the longest it may write. The longest is many times
 * a usual one: holding it for a call alone would refuse people with a third
 * of their day left, so it is held only beside other running calls
 * (`holdAllowance`). The settle corrects it either way.
 */
function estimateMicros(prices: FallbackPrices, sent: { inputTokens: number; maxTokens: number }): { usual: number; most: number } {
  const withAnswer = (tokens: number) => Math.ceil(sent.inputTokens * prices.prompt + tokens * prices.completion);
  return { usual: withAnswer(Math.min(sent.maxTokens, USUAL_ANSWER_TOKENS)), most: withAnswer(sent.maxTokens) };
}

/** The call ended: its hold becomes `realMicros`. The owner hears once a day when every account together passed the amount set. */
async function settleFallback(env: GravityEnv, hold: AllowanceHold, alias: string, realMicros: number, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const all = await settleHold(env, hold, alias, realMicros, settings, now, waitUntil);
  const warnAt = usdMicros(settings.free_models_fallback_daily_usd);
  if (all >= warnAt) await alertSpend(env, hold.day, all, warnAt, now, waitUntil);
}

/** The upstream's id of an answer, to read its cost later (`settleStoppedCalls`). */
const generationIdOf = (answer: Response): string | null => {
  const id = answer.headers.get("x-generation-id");
  return id && /^[\w-]{1,120}$/.test(id) ? id : null;
};

/** What the upstream billed for an answer, in micros; null: it has no record of it (yet). Throws when it couldn't say. */
async function billedMicros(env: GravityEnv, generationId: string): Promise<number | null> {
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
 * never billed, and costs nothing; while the upstream can't say, it waits as
 * long, then counts at its guess.
 */
export async function settleStoppedCalls(env: GravityEnv, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (!keySet(env)) return;
  const parked = await parkedHolds(env, RECORDS_PER_TICK);
  if (!parked.length) return;
  const settings = await readCloudSettings(env);
  await Promise.all(parked.map(async (hold) => {
    const waited = now - hold.stoppedAt >= RECORD_WAIT_MS;
    let micros: number | null;
    try {
      micros = (await billedMicros(env, hold.generationId)) ?? (waited ? 0 : null);
    } catch (error) {
      if (!waited) return;
      reportCloudFailure("cloud.free_models.record_unread", { message: error instanceof Error ? error.message : "unknown" });
      micros = hold.micros;
    }
    if (micros !== null) await settleFallback(env, hold, hold.alias, micros, settings, now, waitUntil);
  }));
}

const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;

/** One email per day and amount: a raised amount alerts again. It stops nobody. */
async function alertSpend(env: GravityEnv, day: string, micros: number, warnMicros: number, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  await sendOwnerAlert(env, {
    key: `free_models_fallback_spend:${day}:${warnMicros}`,
    kind: "free_models_fallback_spend",
    userId: null,
    subject: `DAEX Free Models: DAEX's own key spent ${dollars(warnMicros)} today`,
    reason: "Every account together passed the amount set in `free_models_fallback_daily_usd`. Nobody is stopped: each account still has its own daily limit. Check the OpenRouter balance.",
    counts: { Day: day, Spent: dollars(micros), "Warn at": dollars(warnMicros) },
  }, now, waitUntil);
}

/**
 * The upstream refused DAEX's key or its credit: Sentry, one owner email a
 * day per status, and the fallback is skipped for `KEY_REFUSED_PAUSE_MS`.
 */
async function noteFallbackRefused(env: GravityEnv, status: number, code: string, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  reportCloudFailure("cloud.free_models.fallback_refused", { status, code: code || `http_${status}` });
  await writeSetting(env, KEY_REFUSED_AT, String(now), now);
  await sendOwnerAlert(env, {
    key: `free_models_fallback_key:${utcDay(now)}:${status}`,
    kind: "free_models_fallback_key",
    userId: null,
    subject: status === 402
      ? "DAEX Free Models: the paid fallback is out of credit"
      : "DAEX Free Models: the paid fallback's key was refused",
    reason: `OpenRouter answered ${status}${code ? ` (${code})` : ""} to DAEX's key. Calls Gravity can't answer get Gravity's answer again, and the models only this key runs don't answer; the key is tried again after ${KEY_REFUSED_PAUSE_MS / 60_000} minutes.`,
    counts: { Status: status },
  }, now, waitUntil);
}

/**
 * The call as DAEX's own key sends it, or null when it can't go (an alias it
 * doesn't serve, content the model doesn't read here unless
 * `attachmentsAsNotes`, a request past the size limit). Only the listed
 * fields pass; the output limit is held to the alias's and always sent; hosts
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
): { json: string; inputTokens: number; stream: boolean; maxTokens: number } | null {
  const readable = textOnly(body.messages) || (how.images && imagesOnly(body.messages));
  const messages = readable ? body.messages : how.attachmentsAsNotes ? withAttachmentNotes(body.messages, how.images) : null;
  if (!messages) return null;
  const out: Record<string, unknown> = {};
  for (const field of PASSED_FIELDS) if (body[field] !== undefined) out[field] = body[field];
  out.messages = messages;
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
  if (bytes > (how.images ? OWN_KEY_MAX_REQUEST_BYTES : FALLBACK_MAX_REQUEST_BYTES)) return null;
  return { json, inputTokens: estimatedInputTokens(bytes, messages), stream, maxTokens };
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
 * (`usage.cost`, dollars), or with none its tokens at the price ceiling.
 * With no usage at all (a stream stopped or broken): the request's estimated
 * input tokens and the answer's text bytes (a stream's content, reasoning
 * and tool calls; a plain answer's whole body) as tokens, at the ceiling.
 */
function realCostMicros(prices: FallbackPrices, usage: Record<string, unknown> | null, sent: { inputTokens: number; answerBytes: number }): number {
  if (usage && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) return costMicros(usage.cost);
  if (usage) {
    reportCloudFailure("cloud.free_models.cost_missing", { model: prices.model });
    return Math.ceil(tokenCount(usage.prompt_tokens ?? usage.input_tokens) * prices.prompt + tokenCount(usage.completion_tokens ?? usage.output_tokens) * prices.completion);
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
    `DAEX Free Models on DAEX's own key (${mode}; warns at ${dollars(usdMicros(settings.free_models_fallback_daily_usd))} a day, stops nobody): `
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
  limits: FallbackLimits;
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
  /** Counts the call (meter, days, the chat's row), once the fallback answered; a no-op when Gravity counted it. */
  count: () => Promise<void>;
  /** The call's tokens, counted as any call's. */
  recordTokens: (usage: Record<string, unknown>) => Promise<void>;
  /** Work after the answer (give-backs, the settle, owner alerts): `waitUntil`, or awaited with none. */
  keep: (work: Promise<unknown>) => Promise<unknown>;
};

/**
 * What the fallback did with a call: its answer; the person stopped it
 * (`cancelled`); its plain answer was lost after the call was counted
 * (`unavailable`); or, after Gravity couldn't answer the call, a refusal
 * of the request itself (400, 413, 422) for the person, or any refusal when
 * this is the model's only upstream. Null: it couldn't take the call.
 * `no_room`: the account's day is spent, or held by its other running calls.
 */
export type FallbackResult =
  | { kind: "answer"; response: Response }
  | { kind: "cancelled" }
  | { kind: "unavailable" }
  | { kind: "refused"; refusal: UpstreamRefusal }
  | { kind: "no_room" }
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
  const hold = await holdAllowance(env, call.userId, estimateMicros(prices, sent), call.limits.accountMicros, now);
  if (!hold) {
    logFallback("no_room");
    return { kind: "no_room" };
  }
  let answer: Response;
  try {
    answer = await fallbackFetch(env, sent.json, sent.stream, call.signal);
  } catch (error) {
    // A stream's headers come before its work: one that broke here did nothing, and the hold goes back.
    // A plain call may have done its work before its answer was lost: the hold stays, and counts as spent.
    if (sent.stream) await call.keep(releaseHold(env, hold));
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
    if (only) return { kind: "refused", refusal: refused };
    if (call.gravity !== "untried" && (refused.status === 400 || refused.status === 413 || refused.status === 422)) return { kind: "refused", refusal: refused };
    return null;
  }
  try {
    await call.count();
  } catch (error) {
    // The upstream already answered: its work is done or under way, so the hold stays, and counts as spent.
    await answer.body?.cancel().catch(() => undefined);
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
  const generationId = generationIdOf(answer);
  const ended = (usage: Record<string, unknown> | null, answerBytes: number) => call.keep((async () => {
    const micros = realCostMicros(prices, usage, { inputTokens: sent.inputTokens, answerBytes });
    await (!usage && generationId
      ? parkHold(env, hold, model.alias, generationId, micros, Date.now())
      : settleFallback(env, hold, model.alias, micros, call.limits.settings, Date.now(), defer))
      .catch((error: unknown) => {
        // The hold stays, and counts as spent at its estimate.
        reportCloudFailure("cloud.free_models.settle_failed", { message: error instanceof Error ? error.message : "unknown" });
      });
    if (usage) await call.recordTokens(usage);
  })());
  const { headers, streams } = relayHeaders(answer);
  if (streams) return { kind: "answer", response: new Response(watchedStream(answer.body!, fallbackAnswerReader(), (read) => ended(read.usage, read.textBytes)), { status: answer.status, headers }) };
  let text: string;
  try {
    text = await answer.text();
  } catch (error) {
    // The work was done and its answer lost: it waits for the upstream's record, or with none the hold stays, and
    // counts as spent. The person stopped it, or hears it failed.
    if (generationId) await ended(null, 0);
    if (call.signal?.aborted) return { kind: "cancelled" };
    reportCloudFailure("cloud.free_models.fallback_body_failed", { message: error instanceof Error ? error.message : "unknown" });
    return { kind: "unavailable" };
  }
  const relayed = relayPlain(text, answer.status, headers);
  await ended(relayed.usage, new TextEncoder().encode(text).byteLength);
  return { kind: "answer", response: relayed.response };
}
