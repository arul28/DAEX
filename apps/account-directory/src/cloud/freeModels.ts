import { unverifiedLimit } from "./unverifiedBackstop";
import {
  ADE_FREE_MODELS,
  ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL,
  adeFreeModelByAlias,
  adeFreeModelById,
  type AdeFreeModel,
} from "../../../desktop/src/shared/adeFreeModels";
import { readBoundedBody } from "../sinkUtils";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { captureFreeModelsRefusal, type CloudWaitUntil, type FreeModelsRefusalCode, type FreeModelsRefusalEvent, type FreeModelsRefusalScope } from "./analytics";
import {
  CLOUD_FREE_MODELS_CHAT_HEADER,
  CLOUD_FREE_MODELS_TERMS_VERSION,
  CLOUD_PATHS,
  type CloudFreeModelsErrorCode,
  type CloudFreeModelsState,
  type CloudSponsoredConsent,
} from "./contract";
import {
  ALL,
  accountEmailHash,
  adsCountryHas,
  clientIp,
  clientUa,
  countStatement,
  countOf,
  countUnder,
  gravitySessionId,
  hashedEmailFor,
  askFreeModelCoverage,
  readDevice,
  sponsoredFormatOf,
  type GravityEnv,
} from "./gravity";
import {
  clearFreeViewers,
  FREE_MODELS_OLDEST_ANSWER_VERSION,
  FREE_MODELS_OTHER_PROVIDERS_VERSION,
  freeYesHolds,
  honorFreeGpc,
  outsideInferenceCountries,
  readFreeConsent,
  shownFreeConsent,
  statedTermsVersion,
  yesNamesOtherProviders,
} from "./freeModelsConsent";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, badRequest, json, readJson, shortString } from "./http";
import { utcDay } from "./plans";
import { readCloudSettings, type CloudSettings } from "./settings";
import { gpcOptsOut, sponsoredRequester, type SponsoredRequester } from "./sponsoredConsent";
import { inferenceReaches, inferenceSwitch, isTester, type InferenceSwitch } from "./sponsoredSwitch";
import { freeModelsHoldOf, freeModelsLockOf, settleForFreeModels, isUnverifiedFreeAccount } from "./freePlanGithub";
import { markThrottle, meterCallStatement, meterTokensStatement, readFreeModelMeter, throttleOf } from "./freeModelsMeter";
import { barEmpty, chargeGravityCall, readFreeModelsBar, usageOfBar } from "./freeModelsBar";
import {
  FALLBACK_STICKY_MS,
  callFallback,
  fallbackLimits,
  fallbackMode,
  gravityPaused,
  noteGravityAnswered,
  noteGravityFailure,
  servedOnOwnKey,
  type FallbackCall,
  type FallbackLimits,
} from "./freeModelsFallback";
import { estimatedInputTokens, fitAttachments, lastUserText, textOnly } from "./freeModelsContent";
import { readRefusal, relayHeaders, relayPlain, startedStream, tokenCount, usageReader, watchedStream, type UpstreamRefusal } from "./freeModelsStream";
import { isCompAccount, isProduction, loadAccount, logCloud, planIdOf, reportCloudFailure, takeRequest, type AccountRow } from "./store";

/**
 * ADE Free Models: Gravity's hosted models (inference.trygravity.ai) and a
 * few DAEX's own key runs (`freeModelsFallback.ts`), paid for by the
 * sponsored cards in the chats that use them, on any plan and any machine. OpenCode runs them through its OpenAI-compatible provider
 * `ade-free`, pointed here with the account's own sign-in; this Worker holds
 * Gravity's key, checks every rule on every call, and forwards the call with
 * what Gravity needs to pay for it: the chat's session (the same one its cards
 * use), the person's hashed email, and the address of the person watching
 * (never the address of the machine the chat runs on).
 *
 * A call goes only when all hold, in this order:
 * - the switch: the `gravity_inference` setting held under `GRAVITY_INFERENCE`,
 *   both keys set, and `all` reaching non-testers only while ads are live;
 * - the Free plan's GitHub rule (`freePlanGithub.ts` `freeModelsHoldOf`): a
 *   Free account with no card on file needs a GitHub account 30 days old, not
 *   used by another ADE account. Locked otherwise (`free_models_locked`); a
 *   card saved with no charge, or a paid plan, unlocks them;
 * - the account's yes to the ADE Free Models sheet, for the current terms;
 * - someone has the chat open in ADE (`POST /seen` from their device): a
 *   record no older than 10 minutes, or a turn still running (a call in the
 *   last 5 minutes) with a record no older than an hour. Automations,
 *   scheduled wakes and chats nobody watches get nothing;
 * - the watcher is in Gravity's inference countries (`GRAVITY_INFERENCE_COUNTRIES`,
 *   default US/CA), OR in a Gravity ad country (`GRAVITY_COUNTRIES`, default
 *   US/CA/GB/AU) while DAEX's own-key fallback is on (those calls route
 *   strictly to DAEX's own key and never hit Gravity Inference);
 * - cards (`freeModelsMeter.ts`): an account that keeps calling with no card
 *   asked for in these chats is slowed to 2 calls a minute (a 429 with
 *   `retry-after`, which OpenCode waits out), then paused
 *   (`free_models_no_cards`) until its next card request;
 * - the account's minute (a 429 with `retry-after`, which OpenCode waits out);
 * - the account's daily bar (`freeModelsBar.ts`), one for every model: a
 *   refusal once it is used up;
 * - for a call that goes to Gravity, ADE's minute there (a 429 as above) and
 *   the account's day there, under Gravity's own limit for one person. Past
 *   either, the call goes to DAEX's own key where it may.
 *
 * A call Gravity refused as uncovered (no recent card request in the chat's
 * session: a launch's first message, a message from the CLI or an agent, a
 * long run) gets a card request from the server (`askFreeModelCoverage`),
 * then goes to Gravity once more.
 *
 * A call that passed all of them and that Gravity couldn't answer (ADE's
 * minute, Gravity's retry-safe busy answer, or any failure that is Gravity's
 * and not the call's: `gravityFailed`, unreachable, no start in time) may go to the paid fallback
 * (`freeModelsFallback.ts`) instead, under its own dollar limits; a chat it
 * served stays there for a few minutes. With no room there, the call gets
 * the same answer it gets without it.
 *
 * Refusals are OpenAI-shaped errors with ADE's words and a
 * `CloudFreeModelsErrorCode`. Only Gravity's own retry-safe 429, a slowed
 * account's 429 and the two minute limits' 429s are 429s: OpenCode's client
 * retries 429 and 5xx answers, so everything else is a 4xx it shows at once.
 */

/**
 * Gravity's own id for each ADE Free Model it hosts. A model can move here
 * without an app release. One that isn't here runs only on DAEX's own key.
 */
const GRAVITY_MODELS: Record<string, string> = {
  "deepseek-v4.1-flash-1214": "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash": "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "glm-5.3-flash": "@cf/zai-org/glm-5.3-flash",
};

const DEFAULT_INFERENCE_BASE = "https://inference.trygravity.ai/v1";
/** Gravity's refusal of a call that no recent card request in the chat's session covers. */
const GRAVITY_UNCOVERED = "gravity_turn_uncovered";
const isUncovered = (refusal: UpstreamRefusal): boolean => refusal.status === 403 && refusal.code === GRAVITY_UNCOVERED;
const GRAVITY_COUNTRY = "unsupported_country_region_territory";
/** Gravity's retry-safe answer when its own provider is at capacity, for seconds: any other 429 is a limit of its own. */
const atCapacity = (refusal: UpstreamRefusal): boolean => refusal.status === 429 && refusal.code === "provider_rate_limited";
/** A model Gravity no longer serves: a 400 with no code ("Unsupported model.", seen live 2026-12-15). */
const modelGone = ({ status, code, message }: UpstreamRefusal): boolean =>
  status === 404 || (status === 400 && (code === "model_not_found" || /\b(unsupported|unknown) model\b/i.test(message)));
/** Gravity's failures that end by themselves: down (a 5xx), or a limit of its own (a 429 but the capacity one). Sentry hears of them by rate (`noteGravityFailure`). */
const clearsByItself = (refusal: UpstreamRefusal): boolean => refusal.status >= 500 || (refusal.status === 429 && !atCapacity(refusal));
/**
 * Gravity can't serve the call, and no model ran. Some of these end by themselves (`clearsByItself`). The rest last
 * until the owner acts, so each is reported at once: DAEX's key or account refused there (401, 402, 403, 423), or a
 * model it dropped. A call still uncovered counts too. Never the person's country, a request that is itself wrong, or
 * a 424 (the model answered).
 */
const gravityFailed = (refusal: UpstreamRefusal): boolean =>
  clearsByItself(refusal) || [401, 402, 423].includes(refusal.status) || (refusal.status === 403 && refusal.code !== GRAVITY_COUNTRY) || modelGone(refusal);
/** A stream Gravity hasn't started to answer in this long has failed: the call goes to the fallback. */
const GRAVITY_STREAM_START_MS = 60_000;
/** Gravity's request size limit. */
const GRAVITY_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/**
 * The most of a call this server reads: the desktop relay's own limit. A call past Gravity's limit loses its
 * oldest attachments first (`fitAttachments`).
 */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/** Gravity's output limit per call. */
const MAX_OUTPUT_TOKENS = 65_536;
/** Calls one account may send Gravity a UTC day: under its own limit for one person (3,000). Past it, DAEX's own key takes them. */
const GRAVITY_DAILY_REQUESTS = 2_900;
/** A person "has the chat open" when a device of theirs said so this recently. */
const VIEWER_FRESH_MS = 10 * 60_000;
/** A turn still running: its last call this recently, with the person's record no older than `RUNNING_VIEWER_MS`. */
const RUNNING_TURN_MS = 5 * 60_000;
const RUNNING_VIEWER_MS = 60 * 60_000;

/** An answer as an OpenAI error, which OpenCode shows as it is. */
const openAiError = (code: string, message: string, status: number, type = "invalid_request_error"): Response =>
  json({ error: { message, type, code } }, status);

const COUNTRY_INFERENCE_ONLY_MESSAGE = "DAEX Free Models are available only in the US and Canada for now.";
const COUNTRY_WITH_FALLBACK_MESSAGE = "DAEX Free Models are available only in the US, Canada, the UK, and Australia for now.";
const countryRefusalMessage = (fallbackExpanded: boolean): string =>
  (fallbackExpanded ? COUNTRY_WITH_FALLBACK_MESSAGE : COUNTRY_INFERENCE_ONLY_MESSAGE);

const MESSAGES: Record<CloudFreeModelsErrorCode, string> = {
  free_models_off: "DAEX Free Models aren't available right now.",
  free_models_consent: "Turn on DAEX Free Models in DAEX first.",
  free_models_country: COUNTRY_INFERENCE_ONLY_MESSAGE,
  free_models_not_watched: "DAEX Free Models run only while you have this chat open in DAEX. Open the chat to continue.",
  free_models_limit: "You've used DAEX Free Models a lot in a short time. Try again in a minute.",
  free_models_unknown_model: "That isn't one of the DAEX Free Models.",
  free_models_too_large: "This request is too large for DAEX Free Models (8 MB of text at most).",
  free_models_unavailable: "DAEX Free Models couldn't answer just now. Try again soon.",
  free_models_locked: "Add a card (no charge) in DAEX to unlock DAEX Free Models.",
  // Its opening words are how older apps know this refusal (`adeFreeModelsRefusal.ts`, the iPhone's `CloudSponsored.swift`): keep them.
  free_models_no_cards: "DAEX Free Models are paid for by the ads in your chats. They are paused because no ad was asked for during a long stretch of work. Send a message with this chat on screen in DAEX: the ad it asks for brings them back.",
};
const STATUS: Record<CloudFreeModelsErrorCode, number> = {
  free_models_off: 403,
  free_models_consent: 403,
  free_models_country: 403,
  free_models_not_watched: 403,
  free_models_limit: 403,
  free_models_unknown_model: 400,
  free_models_too_large: 413,
  // 424, never a 5xx: OpenCode would send the same call again.
  free_models_unavailable: 424,
  free_models_locked: 403,
  free_models_no_cards: 403,
};

/** Which rule refused, where the code alone doesn't say (`captureFreeModelsRefusal`). */
type RefusalDetail = { scope: FreeModelsRefusalScope; upstream?: "gravity" | "fallback" };
type Refuse = (code: CloudFreeModelsErrorCode, message?: string, status?: number, detail?: RefusalDetail) => Response;

/** The scope of a refusal no call site named: the rules before any limit, the pause, the day, or an upstream's failure. */
function defaultScope(code: FreeModelsRefusalCode, status: number): FreeModelsRefusalScope {
  if (code === "free_models_no_cards") return status === 429 ? "slowed" : "paused";
  if (code === "free_models_limit") return "daily";
  if (code === "free_models_unavailable" || code === "provider_rate_limited") return "upstream";
  return "gate";
}

/**
 * The 429s OpenCode waits out. Short sentences: the desktop's retry row shows
 * them with the wait after them ("… Next try in 37 s.").
 */
/** A slowed account's (`free_models_no_cards`). */
const SLOWED_MESSAGE = "DAEX Free Models are slowed because no ad was asked for during a long stretch of work. Keep this chat on screen in DAEX; after this reply, your next message there brings back full speed.";
/** The account's minute (`free_models`). */
const ACCOUNT_MINUTE_MESSAGE = "DAEX Free Models are at this account's limit for the minute.";
/** The account's daily bar is used up. Apps show the reset in the person's own time beside it. */
const DAY_USED_MESSAGE = "You've used today's DAEX Free Models. They come back at midnight UTC.";
/** The account's day at Gravity is used, and its calls there may not run on DAEX's key. Its bar may have room for the other models. */
const GRAVITY_DAY_USED_MESSAGE = "You've reached today's limit for DeepSeek and GLM in DAEX Free Models. It resets at midnight UTC.";
/** Every account's minute together (`free_models_all`). */
const BUSY_MESSAGE = "DAEX Free Models are busy.";

/** `/cloud/free-models/*`, or null for any other path. */
export async function routeFreeModels(request: Request, path: string, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  if (path === CLOUD_PATHS.freeModelsChat) {
    if (request.method !== "POST") return openAiError("not_found", "Use POST for chat completions.", 404);
    return handleChat(request, env, userId, now, waitUntil);
  }
  if (path === CLOUD_PATHS.freeModelsModels) {
    if (request.method !== "GET") return openAiError("not_found", "Use GET for the model list.", 404);
    return handleModels(env, userId, now);
  }
  if (path === CLOUD_PATHS.freeModelsConsent || path === CLOUD_PATHS.freeModelsSeen) {
    const allowed = path === CLOUD_PATHS.freeModelsConsent ? "PUT" : "POST";
    if (request.method !== allowed) return null;
    if (!(await takeRequest(env, userId, "free_models_seen", now))) {
      return json({ error: { code: "rate_limited", message: "Too many requests from this account in the last minute. Try again in a minute." } }, 429);
    }
    return path === CLOUD_PATHS.freeModelsConsent ? handleConsent(request, env, userId, now, waitUntil) : handleSeen(request, env, userId, now, waitUntil);
  }
  return null;
}

/**
 * The account state's `freeModels`: undefined while the switch doesn't reach
 * this account (or a key is missing), so a client shows none of them.
 */
export async function freeModelsAccountState(env: GravityEnv, account: AccountRow, who: SponsoredRequester, now: number): Promise<CloudFreeModelsState | undefined> {
  // No key: no read at all (the account state is polled).
  if (!env.GRAVITY_INFERENCE_KEY?.trim() || !env.GRAVITY_API_KEY?.trim()) return undefined;
  const settings = await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  if (!(await inferenceReaches(env, account.user_id, inference))) return undefined;
  return stateOf(env, account, who, now, inference, settings);
}

/** Whether the models only DAEX's own key runs reach this account (`free_models_own_key`, and the key's own switch on). */
async function ownKeyReaches(env: GravityEnv, userId: string, settings: CloudSettings): Promise<boolean> {
  if (fallbackMode(env, settings) === "off" || settings.free_models_own_key === "off") return false;
  return settings.free_models_own_key === "all" || isTester(env, userId);
}

/** The DAEX Free Models this account is offered: each one has a host it may use now, and that answers (not a refused key). */
export async function offeredFreeModels(
  env: GravityEnv,
  userId: string,
  settings: CloudSettings,
  now: number,
  preloadedLimits?: FallbackLimits | null,
): Promise<AdeFreeModel[]> {
  const limits = preloadedLimits !== undefined ? preloadedLimits : await fallbackLimits(env, now, settings);
  const ownKey = (await ownKeyReaches(env, userId, settings)) && limits !== null;
  return ADE_FREE_MODELS.filter((model) => GRAVITY_MODELS[model.alias] || (ownKey && servedOnOwnKey(model.alias)));
}

/**
 * The state every client reads. `locked` and `throttle` are the server's
 * answer: a client shows the rows locked, or a calm notice, and never
 * decides either itself.
 */
async function stateOf(env: GravityEnv, account: AccountRow, who: SponsoredRequester, now: number, inference: InferenceSwitch, settings: CloudSettings): Promise<CloudFreeModelsState> {
  const userId = account.user_id;
  // A browser's Global Privacy Control from the US opts the whole account out.
  const consent = await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now);
  const outsideInference = outsideInferenceCountries(env, who.country);
  const [locked, meter, bar, limits] = await Promise.all([
    freeModelsLockOf(env, account),
    readFreeModelMeter(env, userId),
    readFreeModelsBar(env, userId, settings, now),
    fallbackLimits(env, now, settings),
  ]);
  const offered = await offeredFreeModels(env, userId, settings, now, limits);
  const fallbackEnabled = fallbackMode(env, settings) !== "off";
  const fallbackActive = fallbackEnabled && limits !== null;
  const outside = outsideInference && !(adsCountryHas(env, who.country) && fallbackEnabled);
  const fallbackPaused = outsideInference && !outside && !fallbackActive;
  const available = !outside && !fallbackPaused;
  const visibleModels = outsideInference ? offered.filter((model) => servedOnOwnKey(model.alias)) : offered;
  const throttle = throttleOf(meter, now);
  // UK/AU calls run exclusively on DAEX's own key, which requires terms naming other providers (v2+).
  const shownConsent = outsideInference && available && consent?.consent === "granted" && !yesNamesOtherProviders(consent)
    ? null
    : shownFreeConsent(consent, who);
  return {
    modelIds: visibleModels.map((model) => model.id),
    available,
    ...(outside ? { reason: "country" as const } : fallbackPaused ? { reason: "unavailable" as const } : {}),
    consent: shownConsent,
    // The cards in these chats show where the account's sponsored cards do: its A/B arm, the same on every machine.
    format: await sponsoredFormatOf(env, userId, settings, now, available),
    test: !inference.live,
    ...(locked ? { locked } : {}),
    ...(throttle ? { throttle } : {}),
    usage: usageOfBar(bar),
  };
}

/**
 * The person's answer to the sheet, on every machine. A yes keeps the SHA-256
 * of the account's email now (Gravity needs it on every call) and the terms
 * it was given for; a no keeps nothing of it, and where the person watched
 * from goes in the same transaction. A yes saves only over the answer it
 * read: a no saved meanwhile, on another screen while the email was read,
 * holds. A no saves while the switch is off too.
 */
async function handleConsent(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const consent: CloudSponsoredConsent | null = body.consent === "granted" || body.consent === "declined" ? body.consent : null;
  if (!consent) return badRequest("Say granted or declined.");
  const settings = await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  const reaches = await inferenceReaches(env, userId, inference);
  if (!reaches && consent === "granted") return refusal("free_models_off", 404);
  const who = sponsoredRequester(request);
  if (consent === "granted") {
    const outsideInference = outsideInferenceCountries(env, who.country);
    if (outsideInference) {
      const fallbackEnabled = fallbackMode(env, settings) !== "off";
      if (!adsCountryHas(env, who.country) || !fallbackEnabled) {
        return refusal("free_models_country", STATUS.free_models_country, countryRefusalMessage(fallbackEnabled));
      }
      if (statedTermsVersion(body.termsVersion) < FREE_MODELS_OTHER_PROVIDERS_VERSION) {
        return refusal("free_models_consent", STATUS.free_models_consent, "Update DAEX to turn on DAEX Free Models.");
      }
      if ((await fallbackLimits(env, now, settings)) === null) {
        return refusal("free_models_unavailable");
      }
    }
  }
  const before = await readFreeConsent(env, userId);
  const emailHash = consent === "granted" ? await accountEmailHash(env, userId) : null;
  const guard = consent === "declined" ? "" : before ? " where cloud_free_model_consent.decided_at = ?" : " where 0";
  // A yes keeps the terms the app showed; one from an older app never lowers a newer yes. A no keeps none of it.
  const write = env.DB.prepare(`
    insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, region, gpc, terms_version) values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (user_id) do update set consent = excluded.consent, email_hash = excluded.email_hash, decided_at = excluded.decided_at,
      country = excluded.country, region = excluded.region, gpc = excluded.gpc,
      terms_version = case when excluded.consent = 'granted' and cloud_free_model_consent.consent = 'granted'
        then max(cloud_free_model_consent.terms_version, excluded.terms_version) else excluded.terms_version end${guard}
  `).bind(
    userId, consent, emailHash, now, who.country, who.region,
    // A yes from a browser that sends Global Privacy Control is the person's own choice: it holds there.
    consent === "granted" && gpcOptsOut(who) ? 1 : 0,
    consent === "granted" ? statedTermsVersion(body.termsVersion) : CLOUD_FREE_MODELS_TERMS_VERSION,
    ...(guard && before ? [before.decided_at] : []),
  );
  const [saved] = consent === "declined" ? await env.DB.batch([write, clearFreeViewers(env, userId)]) : [await write.run()];
  if (saved?.meta?.changes) logCloud("cloud.free_models.consent", { consent });
  if (!reaches) {
    return json({ modelIds: [], available: false, reason: "unavailable", consent: "declined", format: "below_reply", test: true } satisfies CloudFreeModelsState);
  }
  // Answered with the lock as it is now: the yes may come before or after the card.
  const account = await loadAccount(env, userId, now);
  await settleForFreeModels(env, account, { now, waitUntil: waitUntilOr(waitUntil) });
  return json(await stateOf(env, account, who, now, inference, settings));
}

const waitUntilOr = (waitUntil?: CloudWaitUntil): CloudWaitUntil => waitUntil ?? ((work) => { void work; });

/**
 * A person has this ADE Free Models chat open, on this device, from here.
 * Kept only while the account's yes holds: it is the address Gravity gets
 * with the chat's calls (the person's, never the chat machine's) and the
 * proof someone watches.
 */
async function handleSeen(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const chatId = shortString(body.chatId, 160);
  const device = readDevice(body.device);
  if (!chatId || !isChatId(chatId) || !device) return badRequest("Name the chat and the device.");
  const ip = clientIp(request);
  if (!ip || !(await inferenceReaches(env, userId, await inferenceSwitch(env)))) return json({ ok: false });
  const who = sponsoredRequester(request);
  // A browser's Global Privacy Control from the US opts the whole account out (and clears every record).
  const consent = await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now);
  if (!freeYesHolds(consent, who)) return json({ ok: false });
  // Written only while the answer is still yes, in the same statement: a no that lands meanwhile wins.
  await env.DB.prepare(`
    insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, os_version, tracking, country, region, seen_at)
    select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    where exists (select 1 from cloud_free_model_consent where user_id = ? and consent = 'granted' and terms_version >= ?)
    on conflict (user_id, chat_id) do update set ip = excluded.ip, ua = excluded.ua, device_type = excluded.device_type,
      os = excluded.os, os_version = excluded.os_version, tracking = excluded.tracking, country = excluded.country,
      region = excluded.region, seen_at = excluded.seen_at
  `).bind(
    userId, chatId, ip, clientUa(request, device), device.type, device.os, device.osVersion ?? null, device.tracking ?? null, who.country, who.region, now,
    userId, FREE_MODELS_OLDEST_ANSWER_VERSION,
  ).run();
  // The GitHub rule is settled here too, so an account that never read its state is held before its first call.
  await settleForFreeModels(env, await loadAccount(env, userId, now), { now, waitUntil: waitUntilOr(waitUntil) });
  return json({ ok: true });
}

/** `GET /v1/models`: the ADE Free Models by the names OpenCode calls them. */
async function handleModels(env: GravityEnv, userId: string, now: number): Promise<Response> {
  const settings = await readCloudSettings(env);
  if (!(await inferenceReaches(env, userId, await inferenceSwitch(env, settings)))) return refusal("free_models_off");
  return json({
    object: "list",
    data: (await offeredFreeModels(env, userId, settings, now)).map((model) => ({ id: model.alias, object: "model", created: 0, owned_by: "ade-free" })),
  });
}

const refusal = (code: CloudFreeModelsErrorCode, status = STATUS[code], message = MESSAGES[code]): Response => openAiError(code, message, status);

type ViewerRow = { ip: string | null; ua: string | null; os: string | null; tracking: string | null; country: string | null; seen_at: number };
/** No request's Global Privacy Control is read here: the call comes from the chat's machine, and a record exists only after a yes that held on the person's device. */
const MACHINE: SponsoredRequester = { country: null, region: null, gpc: false };

/** One model call, checked in the order the module comment lists, then sent to Gravity or on DAEX's own key. */
async function handleChat(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  // Counts after the answer: with no `waitUntil` (a test), the caller waits for them.
  const keep = (work: Promise<unknown>): Promise<unknown> => {
    const settled = work.catch((error: unknown) => reportCloudFailure("cloud.free_models.count_failed", { message: error instanceof Error ? error.message : "unknown" }));
    if (!waitUntil) return settled;
    waitUntil(settled);
    return Promise.resolve();
  };
  // The plan, once the account row is read: the refusal event carries it.
  let plan: FreeModelsRefusalEvent["plan"];
  let comp = false;
  /** `ade_free_models_refused` for a 403, 424 or 429 (`captureFreeModelsRefusal`), after the answer. */
  const note = (code: FreeModelsRefusalCode, status: number, detail?: RefusalDetail): void => {
    if (status !== 403 && status !== 424 && status !== 429) return;
    captureFreeModelsRefusal(env, waitUntil, userId, {
      code, httpStatus: status, scope: detail?.scope ?? defaultScope(code, status), upstream: detail?.upstream, plan, ...(comp ? { comp: true } : {}),
    }, now);
  };
  const refuse: Refuse = (code, message, status = STATUS[code], detail) => {
    void keep(countStatement(env, utcDay(now), ALL, `fm_refused:${code}`).run());
    note(code, status, detail);
    return refusal(code, status, message);
  };

  // One read of the switches for the call: DAEX Free Models' and their fallback's.
  const settings = await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  if (!(await inferenceReaches(env, userId, inference))) return refuse("free_models_off");
  // Honor an opening immediately, including a chat already on the sign-in screen.
  const account = await env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId).first<AccountRow>();
  if (!account) return refuse("free_models_locked");
  plan = planIdOf(account);
  comp = isCompAccount(account);
  if (account.free_github_hold === "no_github" && settings.free_github_gate === "open") {
    await settleForFreeModels(env, account, { now, waitUntil });
  }
  if (freeModelsHoldOf(account) || (await isUnverifiedFreeAccount(env, account) &&
      (account.free_refused_at != null || (isProduction(env) && settings.free_github_gate !== "open" && account.unverified_admitted_at == null)))) {
    return refuse("free_models_locked");
  }
  const consent = await readFreeConsent(env, userId);
  if (!freeYesHolds(consent, MACHINE)) return refuse("free_models_consent");
  const chatId = shortString(request.headers.get(CLOUD_FREE_MODELS_CHAT_HEADER), 160);
  if (!chatId || !isChatId(chatId)) return refuse("free_models_not_watched", "DAEX Free Models run only in a DAEX chat.");
  const readViewer = () => env.DB.prepare("select ip, ua, os, tracking, country, seen_at from cloud_free_model_viewers where user_id = ? and chat_id = ?")
    .bind(userId, chatId).first<ViewerRow>();
  const [found, chat, meter] = await Promise.all([
    readViewer(),
    env.DB.prepare("select last_at, fallback_since from cloud_free_model_chats where user_id = ? and chat_id = ?").bind(userId, chatId).first<{ last_at: number; fallback_since: number | null }>(),
    readFreeModelMeter(env, userId),
  ]);
  // A chat nobody reported yet may be the one a person just launched on DAEX Cloud (`noteFreeModelLaunch`).
  // Read again after the claim, won or lost: a `/seen` for this chat may have landed meanwhile.
  let viewer = found;
  if (!viewer && !chat) {
    await claimLaunchViewer(env, userId, chatId, now);
    viewer = await readViewer();
  }
  if (!viewer?.ip || !watched(viewer, chat, now)) return refuse("free_models_not_watched");
  // The inference caller may share a VM egress IP with unrelated accounts.
  // Only the trusted viewer record identifies the network that opened the chat.
  const viewerRequest = new Request(request.url, { headers: { "cf-connecting-ip": viewer.ip } });
  const network = await unverifiedLimit(env, viewerRequest, account, "free_model_turn", now, waitUntil);
  if (network.refusal) return network.refusal;
  // The person's country, from their device: the chat's machine may be anywhere.
  // Countries in `GRAVITY_COUNTRIES` outside `GRAVITY_INFERENCE_COUNTRIES` (UK, AU)
  // are served strictly on DAEX's own key (never Gravity Inference) when fallback is on.
  const fallbackOnlyCountry = outsideInferenceCountries(env, viewer.country);
  const fallbackEnabled = fallbackMode(env, settings) !== "off";
  let preloadedFallbackLimits: FallbackLimits | null | undefined;
  if (fallbackOnlyCountry) {
    if (!adsCountryHas(env, viewer.country) || !fallbackEnabled) {
      return refuse("free_models_country", countryRefusalMessage(fallbackEnabled));
    }
    if (!yesNamesOtherProviders(consent)) return refuse("free_models_consent");
    preloadedFallbackLimits = await fallbackLimits(env, now, settings);
    if (!preloadedFallbackLimits) {
      return refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" });
    }
  }
  // Gravity needs the hashed email on every call. An iPhone without tracking allowed sends none (`hashedEmailFor`).
  const emailHash = hashedEmailFor(viewer, consent.email_hash);
  if (!emailHash) {
    return refuse("free_models_consent", consent.email_hash
      ? ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL
      : "DAEX couldn't read your account's email when you turned on DAEX Free Models. Turn them off and on again in DAEX.");
  }
  // No card asked for in too long: paused, or slowed to a few calls a minute across every chat.
  const throttle = throttleOf(meter, now);
  if (throttle) {
    void keep(markThrottle(env, userId, throttle, now).then((first) => (first ? countStatement(env, utcDay(now), ALL, `fm_${throttle}`).run() : null)));
    if (throttle === "paused") {
      // The refused reply still asks for its ad, and that request is what lifts the pause: the chat must
      // read as one these models serve today (`freeModelAdGate`), a new chat's first reply included, and
      // an old one whose last call was more than a day ago too.
      await env.DB.prepare(`
        insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at, requests) values (?, ?, ?, ?, 0)
        on conflict (user_id, chat_id) do update set last_at = max(last_at, excluded.last_at)
      `).bind(userId, chatId, now, now).run();
      return refuse("free_models_no_cards");
    }
    if (!(await takeRequest(env, userId, "free_models_slowed", now))) return untilNextMinute(refuse("free_models_no_cards", SLOWED_MESSAGE, 429, { scope: "slowed" }), now);
  }
  const day = utcDay(now);
  // The minute's limits wait, they don't fail the turn: a 429 OpenCode waits out until the window frees.
  if (!(await takeRequest(env, userId, "free_models", now))) return untilNextMinute(refuse("free_models_limit", ACCOUNT_MINUTE_MESSAGE, 429, { scope: "account_minute" }), now);
  const read = await readBoundedBody(request, MAX_REQUEST_BYTES).catch(() => null);
  if (!read) return refuse("free_models_unavailable", UNREADABLE_REQUEST_MESSAGE, 400);
  if (!read.ok) return refuse("free_models_too_large");
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(read.text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return openAiError("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  }
  const model = typeof body.model === "string" ? adeFreeModelByAlias(body.model) ?? adeFreeModelById(body.model) : null;
  const gravityModel = model ? GRAVITY_MODELS[model.alias] : undefined;
  const allowedOnOwnKey = model != null && servedOnOwnKey(model.alias) && (await ownKeyReaches(env, userId, settings));
  // Not on Gravity: only DAEX's own key runs it, where that reaches the account.
  // Outside Gravity Inference countries (UK/AU): only models served on DAEX's own key run.
  if (!model || (!gravityModel && !allowedOnOwnKey) || (fallbackOnlyCountry && !servedOnOwnKey(model.alias))) {
    return refuse("free_models_unknown_model");
  }
  // The day's bar is a refusal: waiting would hold the turn until midnight.
  if (barEmpty(await readFreeModelsBar(env, userId, settings, now))) return refuse("free_models_limit", DAY_USED_MESSAGE);

  // DAEX's own key for this call (`freeModelsFallback.ts`), read only for a call that may use it: null while it is
  // off. For a Gravity-eligible call, also null for an account the meter slowed, and for a yes to terms that name
  // only Gravity. A call that never uses Gravity (an own-key-only model, or a UK/AU viewer outside
  // `GRAVITY_INFERENCE_COUNTRIES`) goes strictly to DAEX's own key (and already verified `yesNamesOtherProviders`).
  const fallbackOnly = !gravityModel || fallbackOnlyCountry;
  let limits: FallbackLimits | null | undefined = preloadedFallbackLimits;
  const fallbackLimitsForCall = async (): Promise<FallbackLimits | null> =>
    (limits !== undefined ? limits : (limits = !fallbackOnly && (throttle || !yesNamesOtherProviders(consent)) ? null : await fallbackLimits(env, now, settings)));
  // Which upstream the call tries first, decided once. DAEX's key first, while it can take calls: at `only`, every
  // call; otherwise a chat whose present stretch there started in the last few minutes (a change of upstream loses
  // the prompt cache), or every chat while Gravity is paused after failures in a row (`noteGravityFailure`). Past
  // that, its next call tries Gravity first.
  const inStretch = chat?.fallback_since != null && now - chat.fallback_since <= FALLBACK_STICKY_MS;
  const ownKeyFirst = fallbackMode(env, settings) === "only" || inStretch;
  const route: "fallback-first" | "gravity-first" =
    !fallbackOnly && (ownKeyFirst || await gravityPaused(env, now)) && (await fallbackLimitsForCall()) ? "fallback-first" : "gravity-first";
  const busy = () => untilNextMinute(refuse("free_models_limit", BUSY_MESSAGE, 429, { scope: "global_minute" }), now);
  // No room on the bar for one more call now: used up meanwhile, or held by the account's other running calls, which
  // settle within the wait.
  const noRoom = async (): Promise<Response> => (barEmpty(await readFreeModelsBar(env, userId, settings, Date.now()))
    ? refuse("free_models_limit", DAY_USED_MESSAGE)
    : untilNextMinute(refuse("free_models_limit", ACCOUNT_MINUTE_MESSAGE, 429, { scope: "account_minute" }), now));
  /** Takes the call's place at Gravity: every account's minute there, and the account's own day there. A used-up day takes none of the minute. */
  const takeGravity = async (): Promise<"ok" | "minute" | "day"> => {
    if ((await countOf(env, day, userId, "fm_gravity")) >= GRAVITY_DAILY_REQUESTS) return "day";
    if (!(await takeRequest(env, ALL, "free_models_all", now))) return "minute";
    return (await countUnder(env, day, userId, "fm_gravity", GRAVITY_DAILY_REQUESTS)) ? "ok" : "day";
  };

  // Room for the fields this server adds to the call.
  if (!fitAttachments(body, GRAVITY_MAX_REQUEST_BYTES - 4 * 1024)) return refuse("free_models_too_large");
  // Once per call, by the upstream that answers it (Gravity before it is asked): the chat's cards follow
  // (`gravity.ts` `freeModelAdGate`), and a turn that runs on keeps its window.
  const countCall = async (): Promise<void> => {
    await env.DB.batch([
      env.DB.prepare(`
        insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at, requests, last_model) values (?, ?, ?, ?, 1, ?)
        on conflict (user_id, chat_id) do update set last_at = excluded.last_at, requests = requests + 1, last_model = excluded.last_model
      `).bind(userId, chatId, now, now, model.alias),
      countStatement(env, day, userId, "fm_request"),
      countStatement(env, day, ALL, "fm_request"),
      meterCallStatement(env, userId, now),
    ]);
  };
  /** DAEX's key refused this call for room on the account's bar alone. */
  let ownKeyFull = false;
  const viaFallback = async (gravity: FallbackCall["gravity"], count: () => Promise<void>): Promise<Response | null> => {
    const callLimits = await fallbackLimitsForCall();
    if (!callLimits) return null;
    const result = await callFallback({
      env, userId, chatId, body, model, limits: callLimits, now, signal: request.signal, gravity, count, keep,
      sessionId: await ownKeySessionId(userId, chatId),
      recordTokens: (usage) => recordUsage(env, userId, chatId, null, usage, Date.now()),
    });
    if (!result) return null;
    // Gravity may still take the call; a model with no other upstream says why.
    if (result.kind === "no_room") {
      ownKeyFull = true;
      return gravity === "never" ? noRoom() : null;
    }
    if (result.kind === "answer") return result.response;
    if (result.kind === "cancelled") return openAiError("cancelled", "The request was cancelled.", 499);
    if (result.kind === "unavailable") return refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" });
    // Its host's own limit, for seconds: OpenCode waits it out.
    if (gravity === "never" && result.refusal.status === 429) return untilNextMinute(refuse("free_models_limit", BUSY_MESSAGE, 429, { scope: "upstream", upstream: "fallback" }), now);
    return upstreamRefusal(result.refusal, model, refuse, note, "fallback", fallbackEnabled);
  };

  if (fallbackOnly) {
    return (await viaFallback("never", countCall)) ?? refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" });
  }
  const outgoing = gravityBody(body, gravityModel, {
    session_id: await gravitySessionId(userId, chatId),
    email_hash: emailHash,
    user_ip: viewer.ip,
  });
  // A Gravity call that never reached the model may go to DAEX's key, once: after Gravity was tried first, or
  // after a fallback-first call the fallback left to Gravity only for its attachments (it reads text only, and a
  // failed Gravity lets them go as notes). Any other fallback-first call that came here already found it unable.
  const fallbackUntried = route === "gravity-first" || !textOnly(body.messages);
  const fallbackAfterGravity = async (gravity: "busy" | "failed", count: () => Promise<void> = async () => undefined): Promise<Response | null> =>
    fallbackUntried ? viaFallback(gravity, count) : null;

  if (route === "fallback-first") {
    const answer = await viaFallback("untried", countCall);
    if (answer) return answer;
    // It couldn't take the call: Gravity, under its limits.
  }
  const place = await takeGravity();
  // Every account's minute is Gravity's capacity: with nowhere else to go, the call waits.
  if (place === "minute") return (await fallbackAfterGravity("busy", countCall)) ?? busy();
  // The account's day at Gravity: its other calls run on DAEX's key, off the same bar. Only a full bar is worth a wait.
  if (place === "day") {
    const answer = await fallbackAfterGravity("failed", countCall);
    if (answer) return answer;
    if (ownKeyFull) return noRoom();
    return (await fallbackLimitsForCall())
      ? refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" })
      : refuse("free_models_limit", GRAVITY_DAY_USED_MESSAGE, undefined, { scope: "gravity_daily" });
  }
  await countCall();

  const askGravityModel = async (): Promise<Response> => {
    // Only the wait for a stream's first data is bounded: a plain call answers once the model is done.
    const late = new AbortController();
    const timer = outgoing.stream === true
      ? setTimeout(() => late.abort(new Error("Gravity didn't start its answer in time.")), GRAVITY_STREAM_START_MS)
      : undefined;
    // The person stopped the turn: Gravity stops too.
    const signal = AbortSignal.any([request.signal, late.signal]);
    try {
      const answer = await fetch(`${(env.GRAVITY_INFERENCE_BASE?.trim() || DEFAULT_INFERENCE_BASE).replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GRAVITY_INFERENCE_KEY!.trim()}`,
          "content-type": "application/json",
          accept: outgoing.stream === true ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(outgoing),
        signal,
      });
      return await startedStream(answer, signal);
    } finally {
      clearTimeout(timer);
    }
  };
  let upstream: Response;
  let refused: UpstreamRefusal | null = null;
  // Uncovered, and every account's minute at Gravity has no room for a second call: busy, not failed.
  let minuteFull = false;
  try {
    upstream = await askGravityModel();
    // No recent card request in the chat's session covers the call: the server asks for one, then Gravity once
    // more, under every account's minute at Gravity as any call.
    if (upstream.status === 403) {
      refused = await readRefusal(upstream);
      const watcher = { ip: viewer.ip, ua: viewer.ua, os: viewer.os, tracking: viewer.tracking, country: viewer.country };
      // The minute first: with no room for the second call, no card request goes for it either.
      if (isUncovered(refused)) minuteFull = !(await takeRequest(env, ALL, "free_models_all", now));
      if (isUncovered(refused) && !minuteFull && (await coverCall(env, { userId, chatId, watcher, emailHash, text: lastUserText(body.messages), live: inference.live, settings }, now, waitUntil))) {
        upstream = await askGravityModel();
        refused = null;
      }
    }
  } catch (error) {
    if (request.signal?.aborted) return openAiError("cancelled", "The request was cancelled.", 499);
    await keep(noteGravityFailure(env, "cloud.free_models.gravity_unreachable", { message: error instanceof Error ? error.message : "unknown" }, true, Date.now()));
    return (await fallbackAfterGravity("failed")) ?? refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "gravity" });
  }
  if (refused || !upstream.ok) {
    refused ??= await readRefusal(upstream);
    // Counted, as a call Gravity's capacity refused is: the 429 OpenCode waits out, as that one's.
    if (minuteFull) return (await fallbackAfterGravity("busy")) ?? busy();
    const failed = gravityFailed(refused);
    const passes = clearsByItself(refused);
    const reported = { status: refused.status, code: refused.code || `http_${refused.status}` };
    // Before the fallback's own wait: an answer Gravity gives another chat meanwhile must end the streak.
    if (passes) await keep(noteGravityFailure(env, "cloud.free_models.gravity_refused", reported, refused.status >= 500, Date.now()));
    const answer = failed || atCapacity(refused) ? await fallbackAfterGravity(failed ? "failed" : "busy") : null;
    // The fallback took the call, and DAEX pays for it: the owner still hears what is wrong at Gravity.
    if (failed && !passes && answer && !isUncovered(refused)) reportCloudFailure("cloud.free_models.gravity_refused", { ...reported, fallback: answer.ok });
    if (answer) return answer;
    return upstreamRefusal(refused, model, refuse, note, "gravity", fallbackEnabled);
  }

  // Every answer: a failure another chat's call met meanwhile isn't known here.
  await keep(noteGravityAnswered(env));
  const charge = (usage: Record<string, unknown>) =>
    keep(chargeGravityCall(env, userId, model.alias, usage, settings, Date.now(), (work) => { void keep(work); }));
  const record = (usage: Record<string, unknown>, answeredModel: unknown) => Promise.all([
    keep(recordUsage(env, userId, chatId, typeof answeredModel === "string" ? answeredModel.slice(0, 120) : gravityModel, usage, Date.now())),
    charge(usage),
  ]);
  const { headers, streams } = relayHeaders(upstream);
  if (streams) {
    // An answer stopped before its usage still takes its request off the bar, by the request's size.
    const watched = watchedStream(upstream.body!, usageReader(), (found) => (found
      ? record(found.usage, found.model)
      : charge({ prompt_tokens: estimatedInputTokens(JSON.stringify(outgoing).length, outgoing.messages) })));
    return new Response(watched, { status: upstream.status, headers });
  }
  const relayed = relayPlain(await upstream.text(), upstream.status, headers);
  if (relayed.usage) await record(relayed.usage, relayed.model);
  return relayed.response;
}

/**
 * Renews the cover of a chat Gravity refused as uncovered (`askFreeModelCoverage`), under the account's
 * minute for it. True when Gravity answered a card request for the chat, so the call may go once more.
 */
async function coverCall(env: GravityEnv, input: Parameters<typeof askFreeModelCoverage>[1], now: number, waitUntil?: CloudWaitUntil): Promise<boolean> {
  try {
    if (!(await takeRequest(env, input.userId, "free_models_cover", now))) return false;
    const covered = await askFreeModelCoverage(env, input, now, waitUntil);
    logCloud("cloud.free_models.cover", { covered });
    return covered;
  } catch (error) {
    reportCloudFailure("cloud.free_models.cover_failed", { message: error instanceof Error ? error.message : "unknown" });
    return false;
  }
}

/**
 * A refusal as a 429 OpenCode waits out: `retry-after` is the seconds until
 * the next minute, when the minute's windows (`takeRequest`) start over, so
 * the turn goes on, slowly, while the person watches. For a slowed account
 * and the two minute limits.
 */
function untilNextMinute(refusal: Response, now: number): Response {
  const waitMs = Math.max(1_000, Math.floor(now / 60_000) * 60_000 + 60_000 - now);
  const headers = new Headers(refusal.headers);
  headers.set("retry-after", String(Math.ceil(waitMs / 1000)));
  headers.set("retry-after-ms", String(waitMs));
  return new Response(refusal.body, { status: 429, headers });
}

/** The chat's id as OpenRouter gets it: scrambled, and not the one Gravity gets, so the two can't be matched. */
const ownKeySessionId = async (userId: string, chatId: string): Promise<string> => (await sha256Hex(`daex.free_models.session\0${userId}\0${chatId}`)).slice(0, 32);

/** A chat's id, never a launch's stand-in record (`launch:<id>`, in any case: SQLite's `like` ignores it). */
const isChatId = (chatId: string): boolean => ROW_ID.test(chatId) && !chatId.toLowerCase().startsWith(LAUNCH_VIEWER_PREFIX);

/** The stand-in record a person's ADE Cloud launch leaves until its chat reports itself. */
const LAUNCH_VIEWER_PREFIX = "launch:";
/** The user agent the iPhone app reports itself with (`hashedEmailFor` in `gravity.ts`). */
const IOS_APP_UA_PREFIX = "DAEX-iOS/";
/**
 * How long a launch's stand-in waits for its chat's first call: a new DAEX
 * Cloud computer can take this long to start, clone and run the chat.
 */
const LAUNCH_CLAIM_MS = 30 * 60_000;

/**
 * A person launched a chat on an ADE Free Model on ADE Cloud (`launches.ts`):
 * its chat id is made on the new computer, so its first call can come before
 * any device says the chat is open. The launch is that say: a stand-in
 * record with the launching device's address, which the launch's first new
 * chat takes over (`claimLaunchViewer`). Only while the account's yes holds;
 * never for an automation's or an agent's launch.
 */
export async function noteFreeModelLaunch(env: GravityEnv, userId: string, request: Request, launchId: string, now: number): Promise<void> {
  const ip = clientIp(request);
  if (!ip || !(await inferenceReaches(env, userId, await inferenceSwitch(env)))) return;
  const who = sponsoredRequester(request);
  const ua = request.headers.get("user-agent")?.trim().slice(0, 512) || null;
  // The iPhone app (a native Apple client) says nothing of its tracking answer here: the
  // stand-in reads as that app with none, so no hashed email goes until the phone reports
  // the chat itself (`hashedEmailFor`).
  const iPhoneApp = /CFNetwork|Darwin/.test(ua ?? "");
  await env.DB.prepare(`
    insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, os, tracking, country, region, seen_at)
    select ?, ?, ?, ?, ?, null, ?, ?, ?
    where exists (select 1 from cloud_free_model_consent where user_id = ? and consent = 'granted' and terms_version >= ?)
    on conflict (user_id, chat_id) do update set ip = excluded.ip, ua = excluded.ua, os = excluded.os, tracking = null,
      country = excluded.country, region = excluded.region, seen_at = excluded.seen_at
  `).bind(
    userId, `${LAUNCH_VIEWER_PREFIX}${launchId}`, ip, iPhoneApp ? `${IOS_APP_UA_PREFIX}launch` : ua, iPhoneApp ? "ios" : null, who.country, who.region, now,
    userId, FREE_MODELS_OLDEST_ANSWER_VERSION,
  ).run();
}

/**
 * Gives a chat nobody reported the newest launch stand-in of the account from
 * the last `LAUNCH_CLAIM_MS`, once: the record becomes the chat's, seen at the
 * claim, and no other chat can use it. True when this chat took one.
 */
async function claimLaunchViewer(env: GravityEnv, userId: string, chatId: string, now: number): Promise<boolean> {
  const launch = await env.DB.prepare(`
    select chat_id from cloud_free_model_viewers where user_id = ? and chat_id glob 'launch:*' and seen_at >= ? order by seen_at desc limit 1
  `).bind(userId, now - LAUNCH_CLAIM_MS).first<{ chat_id: string }>();
  if (!launch) return false;
  // From the claim on, the usual windows run: the chat's own reports keep it watched.
  const moved = await env.DB.prepare("update or ignore cloud_free_model_viewers set chat_id = ?, seen_at = ? where user_id = ? and chat_id = ?")
    .bind(chatId, now, userId, launch.chat_id).run();
  return (moved.meta?.changes ?? 0) > 0;
}

/** Whether someone has the chat open: a fresh record, or a running turn with a recent one. */
function watched(viewer: ViewerRow, chat: { last_at: number } | null, now: number): boolean {
  if (now - viewer.seen_at <= VIEWER_FRESH_MS) return true;
  return chat != null && now - chat.last_at <= RUNNING_TURN_MS && now - viewer.seen_at <= RUNNING_VIEWER_MS;
}

/**
 * The call as Gravity takes it: its own model id, what it requires in place
 * of anything the client sent for them, no `n` or audio (Gravity has
 * neither), the output limit held to Gravity's, and the usage asked for on a
 * stream (so the chat's next card can carry it).
 */
function gravityBody(body: Record<string, unknown>, gravityModel: string, required: { session_id: string; email_hash: string; user_ip: string }): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body, model: gravityModel };
  delete out.n;
  delete out.audio;
  if (Array.isArray(out.modalities) && out.modalities.includes("audio")) delete out.modalities;
  for (const field of ["max_tokens", "max_completion_tokens"] as const) {
    if (out[field] === undefined) continue;
    const value = out[field];
    if (typeof value === "number" && Number.isFinite(value)) out[field] = Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(value)));
    else delete out[field];
  }
  if (out.stream === true) {
    const options = out.stream_options && typeof out.stream_options === "object" && !Array.isArray(out.stream_options) ? out.stream_options as Record<string, unknown> : {};
    out.stream_options = { ...options, include_usage: true };
  } else {
    delete out.stream_options;
  }
  return { ...out, ...required };
}

/**
 * A call's tokens on the chat's row, and its usage in Gravity's ad `usage`
 * shape for the chat's next card (a Gravity call's only: `model` null for a
 * fallback call); the day's totals for the owner's report.
 */
async function recordUsage(env: GravityEnv, userId: string, chatId: string, model: string | null, usage: Record<string, unknown>, now: number): Promise<void> {
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const inputTokens = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const cachedInputTokens = Math.min(inputTokens, tokenCount(details?.cached_tokens ?? usage.cached_tokens));
  const outputTokens = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  const day = utcDay(now);
  const add = (kind: string, amount: number) => env.DB.prepare(`
    insert into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, ?, ?)
    on conflict (day, user_id, kind) do update set count = count + excluded.count
  `).bind(day, ALL, kind, amount);
  // A fallback call's usage (`model` null) leaves the chat's last Gravity usage as it was.
  const lastUsage = model == null ? null : JSON.stringify({ model, inputTokens, cachedInputTokens, outputTokens });
  await env.DB.batch([
    env.DB.prepare(`
      update cloud_free_model_chats set input_tokens = input_tokens + ?, cached_input_tokens = cached_input_tokens + ?, output_tokens = output_tokens + ?,
        last_usage_json = coalesce(?, last_usage_json), last_usage_at = case when ? is null then last_usage_at else ? end
      where user_id = ? and chat_id = ?
    `).bind(inputTokens, cachedInputTokens, outputTokens, lastUsage, lastUsage, now, userId, chatId),
    meterTokensStatement(env, userId, inputTokens, now),
    add("fm_input_tokens", inputTokens),
    add("fm_cached_input_tokens", cachedInputTokens),
    add("fm_output_tokens", outputTokens),
  ]);
}

/** A context error, in any of the ways a provider says it. */
const CONTEXT_ERROR = /context[\s_-]*(length|window)|maximum context|too many tokens|prompt is too long|input is too long|exceeds? the (model'?s? )?(context|token) (limit|window)/i;

/**
 * An upstream's refusal as ADE's. Only Gravity's retry-safe 429 stays a 429;
 * a context error becomes OpenAI's `context_length_exceeded`, which OpenCode
 * compacts on; anything about ADE's key or account there is the owner's to
 * fix (Sentry, `cloud.free_models.<upstream>_refused`) and reads as
 * unavailable. Gravity's own words pass only for a request it found wrong,
 * never for a key; a fallback refusal's words never do (its answers pass as
 * they come).
 */
function upstreamRefusal(
  refusal: UpstreamRefusal,
  model: AdeFreeModel,
  refuseAny: Refuse,
  note: (code: FreeModelsRefusalCode, status: number, detail?: RefusalDetail) => void,
  upstream: "gravity" | "fallback",
  fallbackEnabled: boolean,
): Response {
  const { status, code, message } = refusal;
  const detail: RefusalDetail = { scope: "upstream", upstream };
  const refuse = (refusedCode: CloudFreeModelsErrorCode, words?: string, refusedStatus?: number): Response => refuseAny(refusedCode, words, refusedStatus, detail);
  if (atCapacity(refusal)) {
    note("provider_rate_limited", 429, detail);
    return openAiError("provider_rate_limited", "The model's provider is busy. Try again in a moment.", 429, "rate_limit_error");
  }
  if (status === 429) return refuse("free_models_limit", "You've reached DAEX Free Models' limit for now. Try again later.");
  if (status === 403 && code === GRAVITY_COUNTRY) return refuse("free_models_country", countryRefusalMessage(fallbackEnabled));
  if (status === 413) return refuse("free_models_too_large");
  if ((status === 400 || status === 422) && CONTEXT_ERROR.test(`${code} ${message}`)) {
    return openAiError(
      "context_length_exceeded",
      `This model's maximum context length is ${model.contextWindow} tokens. However, your messages resulted in more tokens. Please reduce the length of the messages.`,
      400,
    );
  }
  // A field ADE should have sent is ADE's to fix; so is any status but a request Gravity found wrong
  // (a key refused, the account suspended, 424's do-not-retry, Gravity down).
  const ours = /^(session_id|email_hash|user_ip)_required$/.test(code);
  if (ours || modelGone(refusal) || (status !== 400 && status !== 422)) {
    // Gravity down is reported by rate, where it was found (`noteGravityFailure`).
    if (upstream === "fallback" || !clearsByItself(refusal)) reportCloudFailure(`cloud.free_models.${upstream}_refused`, { status, code: code || `http_${status}` });
    return refuse("free_models_unavailable");
  }
  if (upstream === "fallback") return refuse("free_models_unavailable", undefined, 400);
  // A request Gravity found wrong (a tool's schema, a parameter): its words help, with anything key-like cut out.
  const words = message.replace(/gr_inf_[A-Za-z0-9_-]+/g, "[key]").replace(/\s+/g, " ").trim().slice(0, 300);
  return refuse("free_models_unavailable", words ? `DAEX Free Models couldn't run this request: ${words}` : MESSAGES.free_models_unavailable, 400);
}
