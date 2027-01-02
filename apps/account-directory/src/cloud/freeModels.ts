import { isDatacenterAsn, isUnverifiedNetworkFull, isVpsSlash48Asn, unverifiedLimit } from "./unverifiedBackstop";
import {
  ADE_FREE_MODELS,
  ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL,
  adeFreeModelByAlias,
  adeFreeModelById,
  type AdeFreeModel,
} from "../../../desktop/src/shared/adeFreeModels";
import { readBoundedBody } from "../sinkUtils";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { captureCloudSafety, captureFreeModelsRefusal, type CloudWaitUntil, type FreeModelsRefusalCode, type FreeModelsRefusalEvent } from "./analytics";
import {
  CLOUD_FREE_MODELS_CHAT_HEADER,
  CLOUD_FREE_MODELS_TERMS_VERSION,
  CLOUD_PATHS,
  type CloudFreeModelsErrorCode,
  type CloudFreeModelsHold,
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
  isScriptedAdClient,
  askFreeModelCoverage,
  readDevice,
  sponsoredFormatOf,
  type GravityEnv,
} from "./gravity";
import {
  clearFreeViewers,
  FREE_MODELS_OTHER_PROVIDERS_VERSION,
  FREE_MODELS_UNASKED_VERSION,
  FREE_YES_STORED_SQL,
  LAUNCH_CLAIM_MS,
  freeStartsOn,
  freeConsentStatement,
  freeYesHolds,
  honorFreeGpc,
  outsideInferenceCountries,
  readFreeConsent,
  shownFreeConsent,
  statedTermsVersion,
  storedFreeYes,
  yesNamesOtherProviders,
  type FreeConsentRow,
} from "./freeModelsConsent";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, badRequest, json, readJson, shortString } from "./http";
import { utcDay } from "./plans";
import { readCloudSettings, type CloudSettings } from "./settings";
import { cloudNetworkOf } from "./adPrice";
import { noteFreeNetwork } from "./freeNetworks";
import { cardRequestOut } from "./sponsoredTurns";
import { gpcOptsOut, requestNetwork, sponsoredRequester, type SponsoredRequester } from "./sponsoredConsent";
import { inferenceReaches, inferenceSwitch, isTester, type InferenceSwitch } from "./sponsoredSwitch";
import { freeModelsHoldOf, freeModelsLockOf, githubClaimStatement, isUnverifiedFreeAccount, isUnverifiedFreeWithClaim, settleForFreeModels } from "./freePlanGithub";
import {
  DATACENTER_UNVERIFIED_ZERO_FILL_STREAK,
  GRAVITY_ZERO_FILL_DAILY_CALLS,
  GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS,
  freeModelMeterStatement,
  markThrottle,
  meterCallStatement,
  meterTokensStatement,
  noAdsHere,
  readFreeModelMeter,
  sustainedZeroFill,
  throttleOf,
  type FreeModelMeter,
} from "./freeModelsMeter";
import { barEmpty, chargeGravityCallPlan, finishGravityBarCharge, readFreeModelsBar, usageOfBar, type HoldRefusal } from "./freeModelsBar";
import {
  FALLBACK_STICKY_MS,
  callFallback,
  clearGravityStreakStatement,
  fallbackMode,
  gravityStreakStatement,
  hasLocalGravityFailureSince,
  isGravityStreakPaused,
  noteGravityAnswered,
  noteGravityFailure,
  ownKeyTakesCalls,
  servedOnOwnKey,
  type FallbackCall,
  type GravityStreakRow,
} from "./freeModelsFallback";
import {
  ACCOUNT_MINUTE_MESSAGE,
  AD_CHECK_MESSAGE,
  AD_CHECK_WAIT_SECONDS,
  BACKGROUND_SLOWED_MESSAGE,
  BUSY_MESSAGE,
  CONNECT_GITHUB_ALL_MODELS_MESSAGE,
  DAY_USED_MESSAGE,
  FLEET_DAY_USED_ALL_MODELS_MESSAGE,
  FLEET_DAY_USED_MESSAGE,
  GRAVITY_DAY_USED_MESSAGE,
  MODEL_DAY_USED_MESSAGE,
  NETWORK_LIMIT_MESSAGE,
  NO_ADS_ALL_MODELS_MESSAGE,
  NO_ADS_SLOWED_MESSAGE,
  OWN_COMPUTER_CONSENT_MESSAGE,
  SLOWED_MESSAGE,
  STATUS,
  USER_SLOWED_MESSAGE,
  countryRefusalMessage,
  defaultScope,
  openAiError,
  refusal,
  retryAfter,
  untilNextMinute,
  type RefusalDetail,
  type Refuse,
} from "./freeModelsRefusals";
import { estimatedInputTokens, fitAttachments, lastUserText, textOnly } from "./freeModelsContent";
import { readRefusal, relayHeaders, relayPlain, startedStream, tokenCount, usageReader, watchedStream, type UpstreamRefusal } from "./freeModelsStream";
import { accountRules, hasRequestRoom, isCompAccount, isProduction, loadAccount, logCloud, planIdOf, refundRequest, reportCloudFailure, takeCappedRequest, takeRequest, type AccountRow } from "./store";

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
 * - a Free account can use the models with smaller limits while admission is
 *   open. A hold (`freeModelsHoldOf`) locks them until it clears or the
 *   account adds a card or moves to a paid plan;
 * - the account's yes to the ADE Free Models sheet, or, where these models
 *   start on with nobody asked (`freeStartsOn`: the US outside California), the
 *   yes saved at the person's first use there, which holds only there;
 * - someone has the chat open in ADE (`POST /seen` from their device): a
 *   record no older than 15 minutes, or a turn still running (a call in the
 *   last 10 minutes) slowed for up to 3 hours since the last look. Automations,
 *   scheduled wakes and chats nobody watches get nothing;
 * - the watcher is in Gravity's inference countries (`GRAVITY_INFERENCE_COUNTRIES`,
 *   default US/CA/GB/AU), OR in a Gravity ad country (`GRAVITY_COUNTRIES`, default
 *   US/CA/GB/AU) while DAEX's own-key fallback is on (those calls route
 *   strictly to DAEX's own key and never hit Gravity Inference);
 * - cards (`freeModelsMeter.ts`): an account that keeps calling with no card
 *   asked for in these chats is slowed to 2 calls a minute, then paused
 *   (`free_models_no_cards`) until its next card request;
 * - the account's minute;
 * - for a call that only DAEX's own key can take: ads (`noAdsHere`: Gravity had
 *   none for ten of this account's card requests in a row, `free_models_no_ads`
 *   until a real one); for all Free Models: the network's limits for unverified
 *   accounts (`unverifiedLimit`, `free_models_connect_github`), and under
 *   sustained zero-fill (`no_fill_streak >= 25`) a tighter daily cap on
 *   Gravity-hosted models (`free_models_no_ads`);
 * - the account's daily bar (`freeModelsBar.ts`): zero-weight Gravity calls
 *   can continue after it runs out. DAEX's own key has two smaller limits: an
 *   unverified account (`free_models_connect_github`), and
 *   every account's day together;
 * - for a call that goes to Gravity, ADE's minute there (a 429) and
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
 * OpenCode's client retries 429 and 5xx answers, so a refusal is a 429 (with
 * `retry-after`) only where a short wait helps: an upstream busy for seconds, a
 * slowed account, the minute's limits, a limit that running calls hold until
 * they end, and a turn whose own ad request is still out. Everything else is a
 * 4xx it shows at once (`freeModelsRefusals.ts`).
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
type GravityCoverOutcome = "not_attempted" | "no_retry" | "retried";
const isUncovered = (refusal: UpstreamRefusal): boolean => refusal.status === 403 && refusal.code === GRAVITY_UNCOVERED;
const GRAVITY_COUNTRY = "unsupported_country_region_territory";
/** A per-user limit takes precedence even if the body names a different 429. */
const userSlowed = (r: UpstreamRefusal): boolean => r.status === 429 && (r.code === "user_slowed" || r.gravityLimit === "user_slowed");
const atCapacity = (r: UpstreamRefusal): boolean => r.status === 429 && r.code === "provider_rate_limited" && !userSlowed(r);
const userSuspended = (r: UpstreamRefusal): boolean => r.status === 403 && r.code === "gravity_user_suspended";
const policyDeclined = (r: UpstreamRefusal): boolean => r.status === 400 && r.code === "gravity_content_policy";
/** A model Gravity no longer serves: a 400 with no code ("Unsupported model.", seen live 2026-12-15). */
const modelGone = ({ status, code, message }: UpstreamRefusal): boolean =>
  status === 404 || (status === 400 && (code === "model_not_found" || /\b(unsupported|unknown) model\b/i.test(message)));
/** Gravity's failures that end by themselves: down (a 5xx), or a limit of its own (a 429 but the capacity one). Sentry hears of them by rate (`noteGravityFailure`). */
const clearsByItself = (refusal: UpstreamRefusal): boolean => refusal.status >= 500 || (refusal.status === 429 && !atCapacity(refusal) && !userSlowed(refusal));
/**
 * Gravity can't serve the call, and no model ran. Some of these end by themselves (`clearsByItself`). The rest last
 * until the owner acts, so each is reported at once: DAEX's key or account refused there (401, 402, 403, 423), or a
 * model it dropped. A call still uncovered counts too. Never the person's country, a request that is itself wrong, or
 * a 424 (the model answered).
 */
const gravityFailed = (refusal: UpstreamRefusal): boolean =>
  !userSuspended(refusal) && !policyDeclined(refusal) && (
    clearsByItself(refusal) || [401, 402, 423].includes(refusal.status) || (refusal.status === 403 && refusal.code !== GRAVITY_COUNTRY) || modelGone(refusal)
  );
/** Slow start can delay the first token by three minutes. Leave another ten seconds for transit. */
const GRAVITY_STREAM_START_MS = 190_000;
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
const VIEWER_FRESH_MS = 15 * 60_000;
/** A turn still running: its last call this recently, with the person's record no older than `RUNNING_VIEWER_MS`. */
const RUNNING_TURN_MS = 10 * 60_000;
const RUNNING_VIEWER_MS = 3 * 60 * 60_000;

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
export async function freeModelsAccountState(env: GravityEnv, account: AccountRow, who: SponsoredRequester, now: number, request?: Request, preloadedSettings?: CloudSettings): Promise<CloudFreeModelsState | undefined> {
  // No key: no read at all (the account state is polled).
  if (!env.GRAVITY_INFERENCE_KEY?.trim() || !env.GRAVITY_API_KEY?.trim()) return undefined;
  const settings = preloadedSettings ?? await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  if (!(await inferenceReaches(env, account.user_id, inference))) return undefined;
  return stateOf(env, account, who, now, inference, settings, request);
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
  ownKeyOpen?: boolean,
  options?: { paidAccount?: boolean; allowOtherProviders?: boolean },
): Promise<AdeFreeModel[]> {
  const paidAccount = options?.paidAccount ?? true;
  const allowOtherProviders = options?.allowOtherProviders ?? true;
  const ownKey = allowOtherProviders && (await ownKeyReaches(env, userId, settings)) && (ownKeyOpen ?? await ownKeyTakesCalls(env, now, settings));
  return ADE_FREE_MODELS.filter((model) => (!model.paidOnly || paidAccount) && (GRAVITY_MODELS[model.alias] || (ownKey && servedOnOwnKey(model.alias))));
}

/**
 * The state every client reads. `locked` and `throttle` are the server's
 * answer: a client shows the rows locked, or a calm notice, and never
 * decides either itself.
 */
async function stateOf(env: GravityEnv, account: AccountRow, who: SponsoredRequester, now: number, inference: InferenceSwitch, settings: CloudSettings, request?: Request): Promise<CloudFreeModelsState> {
  const userId = account.user_id;
  // A browser's Global Privacy Control from the US opts the whole account out.
  const consent = await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now);
  const outsideInference = outsideInferenceCountries(env, who.country);
  const [locked, meter, bar, ownKeyOpen] = await Promise.all([
    freeModelsLockOf(env, account),
    readFreeModelMeter(env, userId),
    readFreeModelsBar(env, userId, settings, now),
    ownKeyTakesCalls(env, now, settings),
  ]);
  const legacyGravityOnlyConsent = !outsideInference && consent?.consent === "granted" && !yesNamesOtherProviders(consent);
  const offered = await offeredFreeModels(env, userId, settings, now, ownKeyOpen, { allowOtherProviders: !legacyGravityOnlyConsent });
  const fallbackEnabled = fallbackMode(env, settings) !== "off";
  const outside = outsideInference && !(adsCountryHas(env, who.country) && fallbackEnabled);
  const fallbackPaused = outsideInference && !outside && !ownKeyOpen;
  const available = !outside && !fallbackPaused;
  const allVisible = outsideInference ? offered.filter((model) => servedOnOwnKey(model.alias)) : offered;
  const freePlan = planIdOf(account) === "free";
  const visibleForPlan = freePlan ? allVisible.filter((model) => !model.paidOnly) : allVisible;
  const upgradeModelIds = freePlan ? allVisible.filter((model) => model.paidOnly).map((model) => model.id) : [];
  const rawThrottle = throttleOf(meter, now);
  const zeroFillActive = noAdsHere(meter) && meter?.card_at != null;
  // Don't report `no_cards` ("no ad was asked for") when the client did ask for ads and Gravity returned zero fill.
  const throttle = rawThrottle && !zeroFillActive ? rawThrottle : null;
  const needNoBar = available && !outsideInference && fallbackMode(env, settings) !== "only" && Number(settings.free_models_gravity_weight_pct) === 0;
  const needGravityRoom = needNoBar || (available && !locked && sustainedZeroFill(meter));
  const checkNetworkFull = available && !locked && Boolean(request) && !(zeroFillActive && rawThrottle === "paused");
  const unverified = freePlan && await isUnverifiedFreeAccount(env, account);
  const datacenterZeroFill = Boolean(request) && unverified && isDatacenterAsn(request!) && (meter?.no_fill_streak ?? 0) >= DATACENTER_UNVERIFIED_ZERO_FILL_STREAK;
  const [gravityHasRoom, background, format, networkFull] = await Promise.all([
    needGravityRoom ? hasGravityRoom(env, bar.day, userId, meter, unverified) : Promise.resolve(true),
    available && !rawThrottle && hasBackgroundTurn(env, userId, now),
    sponsoredFormatOf(env, userId, settings, now, available),
    checkNetworkFull && request ? (datacenterZeroFill ? Promise.resolve(true) : isUnverifiedNetworkFull(env, request, account, now)) : Promise.resolve(false),
  ]);
  const noBar = needNoBar && gravityHasRoom;
  const hold: CloudFreeModelsHold | undefined = !available || locked
    ? undefined
    : (zeroFillActive && rawThrottle === "paused")
      ? { reason: "no_ads", sentence: NO_ADS_ALL_MODELS_MESSAGE }
      : networkFull
        ? { reason: "network", sentence: NETWORK_LIMIT_MESSAGE }
        : (sustainedZeroFill(meter) && !gravityHasRoom) || (outsideInference && noAdsHere(meter))
          ? { reason: "no_ads", sentence: NO_ADS_ALL_MODELS_MESSAGE }
          : zeroFillActive && rawThrottle === "slowed"
            ? { reason: "no_ads_slowed", sentence: NO_ADS_SLOWED_MESSAGE }
            : undefined;
  const noBarModelIds = noBar ? visibleForPlan.filter((model) => GRAVITY_MODELS[model.alias]).map((model) => model.id) : [];
  // Fallback-only countries require terms naming other providers (v2+).
  const shownConsent = outsideInference && available && consent?.consent === "granted" && !yesNamesOtherProviders(consent)
    ? null
    : shownFreeConsent(env, consent, who);
  return {
    modelIds: visibleForPlan.map((model) => model.id),
    ...(upgradeModelIds.length ? { upgradeModelIds } : {}),
    ...(noBarModelIds.length ? { noBarModelIds } : {}),
    available,
    ...(outside ? { reason: "country" as const } : fallbackPaused ? { reason: "unavailable" as const } : {}),
    consent: shownConsent,
    // The cards in these chats show where the account's sponsored cards do: its A/B arm, the same on every machine.
    format,
    test: !inference.live,
    ...(locked ? { locked } : {}),
    ...(hold ? { hold } : {}),
    ...(throttle ? { throttle, throttleReason: "no_cards" as const }
      : background ? { throttle: "slowed" as const, throttleReason: "background" as const } : {}),
    usage: usageOfBar(bar),
  };
}

/**
 * The account's answer for a person's own use of these models (a chat open on
 * their device, a launch they sent). Where the models start on
 * (`freeStartsOn`), the first use saves the yes with the hashed email Gravity
 * needs, never over an answer saved meanwhile. A read of the account saves
 * nothing, so an account that never uses these models keeps no such row. An
 * email that can't be read saves nothing either: a yes without its hash would
 * refuse every call, and the next use tries again.
 */
async function startFreeModels(env: GravityEnv, userId: string, who: SponsoredRequester, now: number): Promise<FreeConsentRow | null> {
  // A browser's Global Privacy Control from the US opts the whole account out (and clears every record).
  const consent = await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now);
  if (!freeStartsOn(env, consent, who)) {
    // A yes whose email couldn't be read when it was saved: read now, or every call stays refused.
    if (freeYesHolds(env, consent, who) && !consent.email_hash) {
      const emailHash = await accountEmailHash(env, userId);
      if (!emailHash) return consent;
      await env.DB.prepare("update cloud_free_model_consent set email_hash = ? where user_id = ? and consent = 'granted' and decided_at = ? and email_hash is null")
        .bind(emailHash, userId, consent.decided_at).run();
      return readFreeConsent(env, userId);
    }
    // A yes nobody was asked for, and the person is now where they must be: their open chats' records still
    // name the old place, and a running turn would keep going on them for hours.
    if (storedFreeYes(consent) && !freeYesHolds(env, consent, who)) await clearFreeViewers(env, userId).run();
    return consent;
  }
  const emailHash = await accountEmailHash(env, userId);
  if (!emailHash) return null;
  const saved = await env.DB.prepare(`
    insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, region, gpc, terms_version)
    values (?, 'granted', ?, ?, ?, ?, 0, ?) on conflict (user_id) do nothing
  `).bind(userId, emailHash, now, who.country, who.region, FREE_MODELS_UNASKED_VERSION).run();
  if (saved.meta?.changes) logCloud("cloud.free_models.consent", { consent: "granted", source: "auto" });
  return readFreeConsent(env, userId);
}

/**
 * The person's answer to the sheet, on every machine. A yes keeps the SHA-256
 * of the account's email now (Gravity needs it on every call) and the terms
 * it was given for; a no keeps nothing of it, and where the person watched
 * from goes in the same transaction. A yes saves only over the answer it
 * read, or over one saved meanwhile with nobody asked: a no saved meanwhile,
 * on another screen while the email was read, holds. A no saves while the switch is off too.
 */
async function handleConsent(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const consent: CloudSponsoredConsent | null = body.consent === "granted" || body.consent === "declined" ? body.consent : null;
  if (!consent) return badRequest("Say granted or declined.");
  const settings = await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  const reaches = await inferenceReaches(env, userId, inference);
  if (!reaches && consent === "granted") return refusal("free_models_off", undefined, 404);
  const who = sponsoredRequester(request);
  if (consent === "granted") {
    if (await fromOwnComputer(env, userId, request, now)) return refusal("free_models_consent", OWN_COMPUTER_CONSENT_MESSAGE);
    const outsideInference = outsideInferenceCountries(env, who.country);
    if (outsideInference) {
      const fallbackEnabled = fallbackMode(env, settings) !== "off";
      if (!adsCountryHas(env, who.country) || !fallbackEnabled) {
        return refusal("free_models_country", countryRefusalMessage(fallbackEnabled));
      }
      if (statedTermsVersion(body.termsVersion) < FREE_MODELS_OTHER_PROVIDERS_VERSION) {
        return refusal("free_models_consent", "Update DAEX to turn on DAEX Free Models.");
      }
      if (!(await ownKeyTakesCalls(env, now, settings))) {
        return refusal("free_models_unavailable");
      }
    }
  }
  const before = await readFreeConsent(env, userId);
  const emailHash = consent === "granted" ? await accountEmailHash(env, userId) : null;
  const overUnasked = `(cloud_free_model_consent.consent = 'granted' and cloud_free_model_consent.terms_version = ${FREE_MODELS_UNASKED_VERSION})`;
  // The whole answer it read, not only its time: a no saved in the same millisecond is another answer.
  const overRead = "(cloud_free_model_consent.decided_at = ? and cloud_free_model_consent.consent = ? and cloud_free_model_consent.terms_version = ?)";
  const guard = consent === "declined" ? "" : ` where ${overUnasked}${before ? ` or ${overRead}` : ""}`;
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
    ...(guard && before ? [before.decided_at, before.consent, before.terms_version] : []),
  );
  const [saved] = consent === "declined" ? await env.DB.batch([write, clearFreeViewers(env, userId)]) : [await write.run()];
  if (saved?.meta?.changes) logCloud("cloud.free_models.consent", { consent });
  if (!reaches) {
    return json({ modelIds: [], available: false, reason: "unavailable", consent: "declined", format: "below_reply", test: true } satisfies CloudFreeModelsState);
  }
  // Answered with the lock as it is now: the yes may come before or after the card.
  const account = await loadAccount(env, userId, now);
  await settleForFreeModels(env, account, { now, waitUntil: waitUntilOr(waitUntil) });
  return json(await stateOf(env, account, who, now, inference, settings, request));
}

const waitUntilOr = (waitUntil?: CloudWaitUntil): CloudWaitUntil => waitUntil ?? ((work) => { void work; });

/**
 * Whether the request comes from the network of one of the account's own DAEX
 * Cloud computers: a script there, never a person at a screen. Its US address
 * would stand in for a person anywhere (`cloudNetworkOf`, as the ad proofs
 * read it). A decline is taken from anywhere.
 */
async function fromOwnComputer(env: GravityEnv, userId: string, request: Request, now: number): Promise<boolean> {
  if (await cloudNetworkOf(env, userId, requestNetwork(request), now) !== "own") return false;
  logCloud("cloud.free_models.own_network_refused", { userId });
  return true;
}

/**
 * A person has this ADE Free Models chat open, on this device, from here.
 * Kept only while the account's yes holds: it is the address Gravity gets
 * with the chat's calls (the person's, never the chat machine's) and the
 * proof someone watches.
 */
/** Max distinct new `chatId` rows a Free account may register on `/cloud/free-models/seen` (defeats synthetic `cards-*` rotation). */
const FREE_SEEN_CHATS_PER_HOUR = 20;
const FREE_SEEN_CHATS_PER_DAY = 40;

async function handleSeen(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const chatId = shortString(body.chatId, 160);
  const device = readDevice(body.device);
  if (!chatId || !isChatId(chatId) || !device) return badRequest("Name the chat and the device.");
  const scripted = isScriptedAdClient(request, device);
  if (scripted) {
    logCloud("cloud.scripted_ad_request_refused", { userId, route: "free_models_seen", reason: scripted });
    captureCloudSafety(env, waitUntil, userId, "scripted_ad_scraper", "free_models_seen", now, { operation: "free_models" });
    return json({ ok: false });
  }
  const ip = clientIp(request);
  if (!ip || !(await inferenceReaches(env, userId, await inferenceSwitch(env)))) return json({ ok: false });
  const who = sponsoredRequester(request);
  // An opt-out is taken from any network, a browser's Global Privacy Control included; a yes and an open chat are not.
  if (await fromOwnComputer(env, userId, request, now)) {
    await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now);
    return json({ ok: false });
  }
  if (!freeYesHolds(env, await startFreeModels(env, userId, who, now), who)) return json({ ok: false });
  const datacenter = isVpsSlash48Asn(request) ? 2 : isDatacenterAsn(request) ? 1 : 0;
  const ua = clientUa(request, device);
  // Refreshing an existing chat row is always unlimited and consumes no new-chat quota.
  const refreshed = await env.DB.prepare(`
    update cloud_free_model_viewers
    set ip = ?, ua = ?, device_type = ?, os = ?, os_version = ?, tracking = ?, country = ?, region = ?, seen_at = ?, datacenter = ?
    where user_id = ? and chat_id = ?
      and exists (select 1 from cloud_free_model_consent where user_id = ? and ${FREE_YES_STORED_SQL})
  `).bind(
    ip, ua, device.type, device.os, device.osVersion ?? null, device.tracking ?? null, who.country, who.region, now, datacenter,
    userId, chatId, userId,
  ).run();
  const account = await loadAccount(env, userId, now);
  if (!refreshed.meta?.changes) {
    // Brand-new chat_id: bound distinct new chats atomically in a single D1 batch using
    // `cloud_sponsored_days` across all plans (immune to consent-toggle clears, old-chat
    // revisits, `launch:*` stand-ins, and concurrent races — and prevents paid accounts from
    // looping synthetic chatIds at 60/min to farm account-wide Free Models meter resets).
    if (!chatId.startsWith(LAUNCH_VIEWER_PREFIX)) {
      const isFree = accountRules(account) === "free";
      const seenPerHour = isFree ? FREE_SEEN_CHATS_PER_HOUR : 60;
      const seenPerDay = isFree ? FREE_SEEN_CHATS_PER_DAY : 150;
      const day = utcDay(now);
      const hourBucket = `fm_seen_chat_h${new Date(now).getUTCHours()}`;
      const [hourRes, , inserted] = await env.DB.batch([
        env.DB.prepare(`
          insert into cloud_sponsored_days (day, user_id, kind, count)
          select ?1, ?2, ?3, 1
          where not exists (select 1 from cloud_free_model_viewers where user_id = ?2 and chat_id = ?4)
            and exists (select 1 from cloud_free_model_consent where user_id = ?2 and ${FREE_YES_STORED_SQL})
            and coalesce((select count from cloud_sponsored_days where day = ?1 and user_id = ?2 and kind = ?3), 0) < ?5
            and coalesce((select count from cloud_sponsored_days where day = ?1 and user_id = ?2 and kind = 'fm_seen_chat'), 0) < ?6
          on conflict (day, user_id, kind) do update set count = count + 1
        `).bind(day, userId, hourBucket, chatId, seenPerHour, seenPerDay),
        env.DB.prepare(`
          insert into cloud_sponsored_days (day, user_id, kind, count)
          select ?1, ?2, 'fm_seen_chat', 1 where changes() > 0
          on conflict (day, user_id, kind) do update set count = count + 1
        `).bind(day, userId),
        env.DB.prepare(`
          insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, os_version, tracking, country, region, seen_at, datacenter)
          select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where changes() > 0
          on conflict (user_id, chat_id) do update set ip = excluded.ip, ua = excluded.ua, device_type = excluded.device_type,
            os = excluded.os, os_version = excluded.os_version, tracking = excluded.tracking, country = excluded.country,
            region = excluded.region, seen_at = excluded.seen_at, datacenter = excluded.datacenter
        `).bind(userId, chatId, ip, ua, device.type, device.os, device.osVersion ?? null, device.tracking ?? null, who.country, who.region, now, datacenter),
      ]);
      if (!inserted.meta?.changes) {
        // Distinguish a concurrent duplicate first-report (row already created) from an actual cap hit.
        const existsNow = !hourRes.meta?.changes && await env.DB.prepare(
          "select 1 as one from cloud_free_model_viewers where user_id = ? and chat_id = ?",
        ).bind(userId, chatId).first<{ one: number }>();
        if (!existsNow) {
          logCloud("cloud.free_models.seen_chat_cap", { userId });
          captureCloudSafety(env, waitUntil, userId, "synthetic_chat_cap", "free_models_seen", now, { operation: "free_models" });
          return json({ ok: false });
        }
      }
    }
  }
  // The GitHub rule is settled here too, so an account that never read its state is held before its first call.
  await settleForFreeModels(env, account, { now, waitUntil: waitUntilOr(waitUntil) });
  await noteFreeNetwork(env, request, account, now);
  return json({ ok: true });
}

/** `GET /v1/models`: the ADE Free Models by the names OpenCode calls them. */
async function handleModels(env: GravityEnv, userId: string, now: number): Promise<Response> {
  const settings = await readCloudSettings(env);
  if (!(await inferenceReaches(env, userId, await inferenceSwitch(env, settings)))) return refusal("free_models_off");
  const [account, consent] = await Promise.all([loadAccount(env, userId, now), readFreeConsent(env, userId)]);
  const paidAccount = planIdOf(account) !== "free";
  const allowOtherProviders = consent?.consent !== "granted" || yesNamesOtherProviders(consent);
  const offered = await offeredFreeModels(env, userId, settings, now, undefined, { paidAccount, allowOtherProviders });
  return json({
    object: "list",
    data: offered.map((model) => ({ id: model.alias, object: "model", created: 0, owned_by: "ade-free" })),
  });
}

type ViewerRow = { ip: string | null; ua: string | null; os: string | null; tracking: string | null; country: string | null; region: string | null; seen_at: number; datacenter: number };

/** One model call, checked in the order the module comment lists, then sent to Gravity or on DAEX's own key. */
async function handleChat(request: Request, env: GravityEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  // Counts after the answer: with no `waitUntil` (a test), the caller waits for them.
  const keep = (work: Promise<unknown>): Promise<unknown> => {
    const settled = work.catch((error: unknown) => reportCloudFailure("cloud.free_models.count_failed", { message: error instanceof Error ? error.message : "unknown" }));
    if (!waitUntil) return settled;
    waitUntil(settled);
    return Promise.resolve();
  };
  // The plan and viewer country, once read: the refusal event carries them.
  let plan: FreeModelsRefusalEvent["plan"];
  let comp = false;
  let viewerCountry: string | undefined;
  /** `ade_free_models_refused` for a 403, 424 or 429 (`captureFreeModelsRefusal`), after the answer. */
  const note = (code: FreeModelsRefusalCode, status: number, detail?: RefusalDetail): void => {
    if (status !== 403 && status !== 424 && status !== 429) return;
    captureFreeModelsRefusal(env, waitUntil, userId, {
      code, httpStatus: status, scope: detail?.scope ?? defaultScope(code, status), upstream: detail?.upstream, plan, ...(comp ? { comp: true } : {}), ...(viewerCountry ? { country: viewerCountry } : {}),
    }, now);
  };
  const refuse: Refuse = (code, message, status = STATUS[code], detail) => {
    void keep(countStatement(env, utcDay(now), ALL, `fm_refused:${code}`).run());
    note(code, status, detail);
    return refusal(code, message, status);
  };

  // One read of the switches for the call: DAEX Free Models' and their fallback's.
  const settings = await readCloudSettings(env);
  const inference = await inferenceSwitch(env, settings);
  if (!(await inferenceReaches(env, userId, inference))) return refuse("free_models_off");
  // Honor an opening immediately, including a chat already on the sign-in screen.
  // Batch all initial read-only lookups into one D1 round-trip while preserving exact refusal precedence.
  const chatId = shortString(request.headers.get(CLOUD_FREE_MODELS_CHAT_HEADER), 160);
  const validChatId = Boolean(chatId && isChatId(chatId));
  const viewerStatement = () => env.DB.prepare("select ip, ua, os, tracking, country, region, seen_at, datacenter from cloud_free_model_viewers where user_id = ? and chat_id = ?")
    .bind(userId, chatId!);
  const initialStmts: D1PreparedStatement[] = [
    env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId),
    githubClaimStatement(env, userId),
    freeConsentStatement(env, userId),
    freeModelMeterStatement(env, userId),
    gravityStreakStatement(env),
  ];
  if (validChatId) {
    initialStmts.push(
      viewerStatement(),
      env.DB.prepare("select last_at, fallback_since from cloud_free_model_chats where user_id = ? and chat_id = ?").bind(userId, chatId!),
    );
  }
  const initialReadStartedAt = Date.now();
  const initialResults = await env.DB.batch(initialStmts);
  const account = (initialResults[0]?.results?.[0] as AccountRow | undefined) ?? null;
  if (!account) return refuse("free_models_locked");
  plan = planIdOf(account);
  comp = isCompAccount(account);
  let unverified = isUnverifiedFreeWithClaim(account, (initialResults[1]?.results?.length ?? 0) > 0);
  let settledOnThisCall = false;
  if (settings.free_github_gate === "open" && (account.free_github_hold === "no_github" || account.free_github_hold === "github_too_new")) {
    settledOnThisCall = true;
    await settleForFreeModels(env, account, { now, waitUntil });
    unverified = await isUnverifiedFreeAccount(env, account);
  }
  if (freeModelsHoldOf(account) || (unverified &&
      (account.free_refused_at != null || (isProduction(env) && settings.free_github_gate !== "open" && account.unverified_admitted_at == null)))) {
    const lock = await freeModelsLockOf(env, account);
    const refusalMessage = lock?.sentence ?? (account.free_refused_at != null
      ? "This computer already used another account's free plan. Add a card (no charge) or pick a paid plan to use DAEX Free Models."
      : undefined);
    return refuse("free_models_locked", refusalMessage);
  }
  const consent = (initialResults[2]?.results?.[0] as FreeConsentRow | undefined) ?? null;
  if (!storedFreeYes(consent)) return refuse("free_models_consent");
  if (!chatId || !validChatId) return refuse("free_models_not_watched", "DAEX Free Models run only in a DAEX chat.");
  let meter = (initialResults[3]?.results?.[0] as FreeModelMeter | undefined) ?? null;
  const gravityStreakRow = (initialResults[4]?.results?.[0] as GravityStreakRow | undefined) ?? null;
  const found = (initialResults[5]?.results?.[0] as ViewerRow | undefined) ?? null;
  const chat = (initialResults[6]?.results?.[0] as { last_at: number; fallback_since: number | null } | undefined) ?? null;
  // A chat nobody reported yet may be the one a person just launched on DAEX Cloud (`noteFreeModelLaunch`).
  // Read again after the claim, won or lost: a `/seen` for this chat may have landed meanwhile.
  let viewer = found;
  let claimedLaunchViewer = false;
  if (!viewer && !chat) {
    claimedLaunchViewer = true;
    await claimLaunchViewer(env, userId, chatId, now);
    viewer = await viewerStatement().first<ViewerRow>();
  }
  if (settledOnThisCall || claimedLaunchViewer) {
    // Re-read meter after slow GitHub settlement or launch-viewer claim so throttle/no-ads state is fresh.
    meter = await readFreeModelMeter(env, userId);
  }
  const watchState = watched(viewer, chat, now);
  if (!viewer?.ip || watchState === "unwatched") return refuse("free_models_not_watched");
  viewerCountry = viewer.country && /^[A-Z]{2}$/.test(viewer.country) ? viewer.country : "unknown";
  // Where the person is, from their device: a yes saved without asking holds only where these models start on. No
  // Global Privacy Control is read here: the call comes from the chat's machine, and a record exists only after a yes
  // that held on the person's device.
  if (!freeYesHolds(env, consent, { country: viewer.country, region: viewer.region, gpc: false })) return refuse("free_models_consent");
  const backgroundSlowed = watchState === "background";
  // The inference caller may share a VM egress IP with unrelated accounts.
  // Only the trusted viewer record identifies the network that opened the chat.
  const viewerRequest = new Request(request.url, { headers: { "cf-connecting-ip": viewer.ip } });
  // Every call counts there, and past the limit all unverified Free Models require GitHub or a card.
  const viewerDatacenter = viewer.datacenter >= 1;
  const viewerVpsSlash48 = viewer.datacenter === 2;
  const datacenterZeroFill = unverified && viewerDatacenter && (meter?.no_fill_streak ?? 0) >= DATACENTER_UNVERIFIED_ZERO_FILL_STREAK;
  const networkFull = datacenterZeroFill
    || (await unverifiedLimit(env, viewerRequest, account, "free_model_turn", now, waitUntil, { datacenter: viewerDatacenter, vpsSlash48: viewerVpsSlash48, precomputedUnverified: unverified })).refusal != null;
  // The person's country, from their device: the chat's machine may be anywhere.
  // Countries in `GRAVITY_COUNTRIES` outside `GRAVITY_INFERENCE_COUNTRIES`
  // are served strictly on DAEX's own key (never Gravity Inference) when fallback is on.
  const fallbackOnlyCountry = outsideInferenceCountries(env, viewer.country);
  const fallbackEnabled = fallbackMode(env, settings) !== "off";
  // Read once, and only for a call that asks.
  let ownKeyOpen: Promise<boolean> | undefined;
  const ownKeyAnswers = (): Promise<boolean> => (ownKeyOpen ??= ownKeyTakesCalls(env, now, settings));
  if (fallbackOnlyCountry) {
    if (!adsCountryHas(env, viewer.country) || !fallbackEnabled) {
      return refuse("free_models_country", countryRefusalMessage(fallbackEnabled));
    }
    if (!yesNamesOtherProviders(consent)) return refuse("free_models_consent");
    if (!(await ownKeyAnswers())) {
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
  const day = utcDay(now);
  // The minute's limits wait, they don't fail the turn: a 429 OpenCode waits out until the window frees.
  // Checked before paused/slowed throttle writes so paused accounts cannot hammer `serveCards()` unboundedly.
  if (!(await takeRequest(env, userId, "free_models", now))) return untilNextMinute(refuse("free_models_limit", ACCOUNT_MINUTE_MESSAGE, 429, { scope: "account_minute" }), now);
  // The refused reply still asks for its ad, and that request is what lifts the pause: the chat must
  // read as one these models serve today (`freeModelAdGate`), a new chat's first reply included, and
  // an old one whose last call was more than a day ago too.
  const serveCards = () => env.DB.prepare(`
    insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at, requests) values (?, ?, ?, ?, 0)
    on conflict (user_id, chat_id) do update set last_at = max(last_at, excluded.last_at)
  `).bind(userId, chatId, now, now).run();
  // No card asked for in too long (or sustained zero-fill with no real ad filling since `card_at`): slowed, then paused.
  const throttle = throttleOf(meter, now);
  const zeroFillThrottled = throttle != null && noAdsHere(meter) && meter?.card_at != null;
  if (throttle) {
    if (!zeroFillThrottled) {
      void keep(markThrottle(env, userId, throttle, now).then((first) => (first ? countStatement(env, utcDay(now), ALL, `fm_${throttle}`).run() : null)));
    }
    if (throttle === "paused") {
      if (zeroFillThrottled && await cardRequestOut(env, userId, chatId, now)) {
        return retryAfter(refuse("free_models_no_ads", AD_CHECK_MESSAGE, 429), AD_CHECK_WAIT_SECONDS * 1000);
      }
      await serveCards();
      if (zeroFillThrottled) captureCloudSafety(env, waitUntil, userId, "zero_fill_sustained_pause", "throttle", now, { operation: "free_models" });
      return zeroFillThrottled
        ? refuse("free_models_no_ads", NO_ADS_ALL_MODELS_MESSAGE)
        : refuse("free_models_no_cards");
    }
  }
  // A background turn with a slowed meter takes just one slot. The meter has priority, as in account state.
  if ((throttle || backgroundSlowed) && !(await takeRequest(env, userId, "free_models_slowed", now))) {
    return untilNextMinute(throttle
      ? (zeroFillThrottled
          ? refuse("free_models_no_ads", NO_ADS_SLOWED_MESSAGE, 429, { scope: "slowed" })
          : refuse("free_models_no_cards", SLOWED_MESSAGE, 429, { scope: "slowed" }))
      : refuse("free_models_not_watched", BACKGROUND_SLOWED_MESSAGE, 429, { scope: "slowed" }), now);
  }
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
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openAiError("bad_request", "Include at least one message.", 400);
  }
  const model = typeof body.model === "string" ? adeFreeModelByAlias(body.model) ?? adeFreeModelById(body.model) : null;
  if (model?.paidOnly && plan === "free") return refuse("free_models_plan_required");
  const gravityModel = model ? GRAVITY_MODELS[model.alias] : undefined;
  const allowedOnOwnKey = model != null && servedOnOwnKey(model.alias) && (await ownKeyReaches(env, userId, settings));
  // Not on Gravity: only DAEX's own key runs it, where that reaches the account.
  // Outside Gravity Inference countries: only models served on DAEX's own key run.
  if (!model || (!gravityModel && !allowedOnOwnKey) || (fallbackOnlyCountry && !servedOnOwnKey(model.alias))) {
    return refuse("free_models_unknown_model");
  }
  // A call that never uses Gravity: a model only DAEX's own key runs, or a viewer outside Gravity's countries.
  const fallbackOnly = !gravityModel || fallbackOnlyCountry;
  // Version-1 consent named only Gravity; routing chat content to OpenRouter/other providers requires version 2+.
  if (fallbackOnly && !yesNamesOtherProviders(consent)) return refuse("free_models_consent");
  // A 403 in OpenAI's shape: OpenCode would send a bare 429 again and again.
  // Account-wide restrictions run before own-key switch advice so we never tell a user to switch
  // to another Free Model when every Free Model is also blocked.
  if (networkFull) return refuse("free_models_connect_github", NETWORK_LIMIT_MESSAGE, undefined, { scope: "network" });
  const zeroFillCapped = sustainedZeroFill(meter);
  if (zeroFillCapped && !(await hasGravityRoom(env, day, userId, meter, unverified))) {
    if (await cardRequestOut(env, userId, chatId, now)) return retryAfter(refuse("free_models_no_ads", AD_CHECK_MESSAGE, 429), AD_CHECK_WAIT_SECONDS * 1000);
    await serveCards();
    captureCloudSafety(env, waitUntil, userId, "zero_fill_sustained_pause", "gravity_cap", now, { operation: "free_models" });
    return refuse("free_models_no_ads", NO_ADS_ALL_MODELS_MESSAGE);
  }
  // DAEX pays for it, and no ad has come for ten of this account's card requests in a row: it waits for a real one.
  if (fallbackOnly && noAdsHere(meter)) {
    // The turn's own ad request may be the one that ends it: the call comes again in a moment.
    if (await cardRequestOut(env, userId, chatId, now)) return retryAfter(refuse("free_models_no_ads", AD_CHECK_MESSAGE, 429), AD_CHECK_WAIT_SECONDS * 1000);
    await serveCards();
    return refuse("free_models_no_ads", fallbackOnlyCountry ? NO_ADS_ALL_MODELS_MESSAGE : undefined);
  }
  const bar = await readFreeModelsBar(env, userId, settings, now);
  const isBarEmpty = barEmpty(bar);
  const gravityWeightPct = Number(settings.free_models_gravity_weight_pct);
  const forcedFallback = fallbackMode(env, settings) === "only";
  if (isBarEmpty && (fallbackOnly || gravityWeightPct > 0 || forcedFallback)) {
    const canSwitch = !fallbackOnlyCountry && !forcedFallback && gravityWeightPct === 0 && await hasGravityRoom(env, day, userId, meter, unverified);
    return refuse("free_models_limit", canSwitch ? MODEL_DAY_USED_MESSAGE : DAY_USED_MESSAGE);
  }

  // Never route a zero-weight call onto the paid key when the bar is empty, even on failure or a sticky route.
  const staysOnGravity = !fallbackOnly && (isBarEmpty || backgroundSlowed || throttle != null || noAdsHere(meter) || !yesNamesOtherProviders(consent));
  const mayUseOwnKey = async (): Promise<boolean> => !staysOnGravity && await ownKeyAnswers();
  // Which upstream the call tries first, decided once. DAEX's key first, while it can take calls: at `only`, every
  // call; otherwise a chat whose present stretch there started in the last few minutes (a change of upstream loses
  // the prompt cache), or every chat while Gravity is paused after failures in a row (`noteGravityFailure`). Past
  // that, its next call tries Gravity first.
  const inStretch = chat?.fallback_since != null && now - chat.fallback_since <= FALLBACK_STICKY_MS;
  const ownKeyFirst = fallbackMode(env, settings) === "only" || inStretch;
  const hadGravityStreak = gravityStreakRow != null;
  const route: "fallback-first" | "gravity-first" =
    !fallbackOnly && (ownKeyFirst || isGravityStreakPaused(gravityStreakRow, now)) && (await mayUseOwnKey()) ? "fallback-first" : "gravity-first";
  const busy = () => untilNextMinute(refuse("free_models_limit", BUSY_MESSAGE, 429, { scope: "global_minute" }), now);
  // No room on DAEX's own key for one more call now: a limit is used up, or running calls hold the rest of it, which
  // settle within the wait.
  const noRoom = ({ limit, spent }: HoldRefusal): Response => {
    if (limit === "fleet") {
      return spent
        ? refuse("free_models_limit", fallbackOnlyCountry ? FLEET_DAY_USED_ALL_MODELS_MESSAGE : FLEET_DAY_USED_MESSAGE, undefined, { scope: "fleet_daily" })
        : untilNextMinute(refuse("free_models_limit", BUSY_MESSAGE, 429, { scope: "fleet_daily" }), now);
    }
    if (!spent) return untilNextMinute(refuse("free_models_limit", ACCOUNT_MINUTE_MESSAGE, 429, { scope: "account_minute" }), now);
    return limit === "unverified"
      ? refuse("free_models_connect_github", fallbackOnlyCountry ? CONNECT_GITHUB_ALL_MODELS_MESSAGE : undefined)
      : refuse("free_models_limit", DAY_USED_MESSAGE);
  };
  /** Takes the call's place at Gravity: every account's minute there, and the account's own day there. A used-up day takes none of the minute. */
  const gravityDailyLimit = zeroFillCapped
    ? (unverified ? GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS : GRAVITY_ZERO_FILL_DAILY_CALLS)
    : GRAVITY_DAILY_REQUESTS;
  const takeGravity = async (): Promise<"ok" | "minute" | "day"> => {
    if (!(await hasGravityRoom(env, day, userId, meter, unverified))) return "day";
    if (!(await takeCappedRequest(env, ALL, "free_models_all", now))) return "minute";
    if (await countUnder(env, day, userId, "fm_gravity", gravityDailyLimit)) return "ok";
    await refundRequest(env, ALL, "free_models_all", now);
    return "day";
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
  /** Refreshes this chat's `last_at` while a long stream stays open so chat-scoped timed cards remain eligible. */
  const touchChat = (): void => {
    void keep(env.DB.prepare("update cloud_free_model_chats set last_at = max(last_at, ?) where user_id = ? and chat_id = ?")
      .bind(Date.now(), userId, chatId).run());
  };
  // Nothing more goes to Gravity or a provider for this call once the person says no, moves to where they must be
  // asked, or turns tracking off, however long an earlier answer took.
  const yesNow = async (otherProviders = false): Promise<boolean> => {
    const [consentRes, viewerRes] = await env.DB.batch([freeConsentStatement(env, userId), viewerStatement()]);
    const answer = (consentRes?.results?.[0] as FreeConsentRow | undefined) ?? null;
    const look = (viewerRes?.results?.[0] as ViewerRow | undefined) ?? null;
    return look != null && freeYesHolds(env, answer, { country: look.country, region: look.region, gpc: false })
      && hashedEmailFor(look, answer.email_hash) != null && (!otherProviders || yesNamesOtherProviders(answer));
  };
  const stopped = async (otherProviders = false): Promise<Response | null> => {
    try {
      return await yesNow(otherProviders) ? null : refuse("free_models_consent");
    } catch (error) {
      reportCloudFailure("cloud.free_models.consent_unread", { message: error instanceof Error ? error.message : "unknown" });
      return refuse("free_models_unavailable");
    }
  };
  const diagOf = (bytes: number, estTokens: number): InvalidRequestDiag => ({
    bytes,
    estTokens,
    messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
    toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    hasAttachments: !textOnly(body.messages),
    stream: body.stream === true,
  });
  /** Why DAEX's key had no room for this call. */
  const ownKey: { full: HoldRefusal | null } = { full: null };
  const viaFallback = async (gravity: FallbackCall["gravity"], count: () => Promise<void>): Promise<Response | null> => {
    if (!(await mayUseOwnKey())) return null;
    const result = await callFallback({
      env, userId, chatId, body, model, settings, now, signal: request.signal, gravity, stopped: () => stopped(true), count, keep,
      sessionId: await ownKeySessionId(userId, chatId),
      recordTokens: (usage) => recordUsage(env, userId, chatId, null, usage, Date.now()),
      onActivity: touchChat,
    });
    if (!result) return null;
    // Gravity may still take the call; a model with no other upstream says why.
    if (result.kind === "no_room") {
      ownKey.full = result.refusal;
      return gravity === "never" ? noRoom(result.refusal) : null;
    }
    if (result.kind === "context_exceeded") return contextExceeded(model);
    if (result.kind === "answer") return result.response;
    if (result.kind === "cancelled") return openAiError("cancelled", "The request was cancelled.", 499);
    if (result.kind === "unavailable") return refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" });
    // Its host's own limit, for seconds: OpenCode waits it out.
    if (gravity === "never" && result.refusal.status === 429) return untilNextMinute(refuse("free_models_limit", BUSY_MESSAGE, 429, { scope: "upstream", upstream: "fallback" }), now);
    const bytes = read.text.length;
    return upstreamRefusal(result.refusal, model, refuse, note, "fallback", fallbackEnabled, diagOf(bytes, estimatedInputTokens(bytes, body.messages)));
  };

  if (fallbackOnly) {
    return (await viaFallback("never", countCall)) ?? refuse("free_models_unavailable", undefined, undefined, { scope: "upstream", upstream: "fallback" });
  }
  const outgoing = gravityBody(body, gravityModel, {
    session_id: await gravitySessionId(userId, chatId),
    email_hash: emailHash,
    user_ip: viewer.ip,
  });
  const outgoingJson = JSON.stringify(outgoing);
  const outgoingBytes = new TextEncoder().encode(outgoingJson).byteLength;
  const estInputTokens = estimatedInputTokens(outgoingBytes, outgoing.messages);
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
  // Catch extreme context overflows locally so OpenCode compacts instead of hitting Gravity with a guaranteed 400.
  if (estInputTokens > model.contextWindow * 2) return contextExceeded(model);
  const place = await takeGravity();
  // Every account's minute is Gravity's capacity: with nowhere else to go, the call waits.
  if (place === "minute") return (await fallbackAfterGravity("busy", countCall)) ?? busy();
  // The account's day at Gravity: its other calls run on DAEX's key, off the same bar. Only a full bar is worth a wait.
  if (place === "day") {
    if (zeroFillCapped) {
      await serveCards();
      return refuse("free_models_no_ads", NO_ADS_ALL_MODELS_MESSAGE);
    }
    if (isBarEmpty) return refuse("free_models_limit", DAY_USED_MESSAGE);
    const answer = await fallbackAfterGravity("failed", countCall);
    if (answer) return answer;
    const { full } = ownKey;
    // The bar, or a short wait, is the answer. The key's other limits are not this model's: its day at Gravity is what ran out.
    if (full) return full.limit === "bar" || !full.spent ? noRoom(full) : refuse("free_models_limit", GRAVITY_DAY_USED_MESSAGE, undefined, { scope: "gravity_daily" });
    return (await mayUseOwnKey())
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
        body: outgoingJson,
        signal,
      });
      return await startedStream(answer, signal);
    } finally {
      clearTimeout(timer);
    }
  };
  let upstream: Response;
  let refused: UpstreamRefusal | null = null;
  let gravityCoverOutcome: GravityCoverOutcome = "not_attempted";
  // Uncovered, and every account's minute at Gravity has no room for a second call: busy, not failed.
  let minuteFull = false;
  // Always re-verify consent + viewer right before sending chat content/IP/email hash to Gravity
  // (`yesNow` is batched into 1 D1 RTT).
  const ended = await stopped();
  if (ended) return ended;
  try {
    upstream = await askGravityModel();
    // No recent card request in the chat's session covers the call: the server asks for one, then Gravity once
    // more, under every account's minute at Gravity as any call.
    if (upstream.status === 403) {
      refused = await readRefusal(upstream);
      const watcher = { ip: viewer.ip, ua: viewer.ua, os: viewer.os, tracking: viewer.tracking, country: viewer.country };
      // Check per-account cover room before consuming the shared global minute so an exhausted
      // account cannot burn fleet-wide Gravity capacity on repeated uncovered 403s.
      const canCover = isUncovered(refused) && await hasRequestRoom(env, userId, "free_models_cover", now);
      if (canCover) minuteFull = !(await takeCappedRequest(env, ALL, "free_models_all", now));
      if (canCover && !minuteFull) {
        const covered = await coverCall(env, { userId, chatId, watcher, emailHash, text: lastUserText(body.messages), live: inference.live, settings, stillYes: yesNow }, now, waitUntil);
        const endedSince = await stopped();
        if (endedSince || !covered) await refundRequest(env, ALL, "free_models_all", now);
        if (endedSince) return endedSince;
        // A retry can use coverage from a concurrent request. It does not prove an ad was delivered.
        gravityCoverOutcome = covered ? "retried" : "no_retry";
        if (covered) {
          upstream = await askGravityModel();
          refused = null;
        }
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
    // A user's restriction or content decision never sends this call to another provider or affects other accounts.
    if (userSlowed(refused)) {
      return retryAfter(refuse("free_models_limit", USER_SLOWED_MESSAGE, 429, { scope: "slowed", upstream: "gravity" }), refused.retryAfterMs ?? 60_000);
    }
    if (userSuspended(refused)) {
      logCloud("cloud.free_models.user_suspended", { userId });
      return refuse("free_models_unavailable", "Free model access is paused for your account. Please contact support.", 403);
    }
    if (policyDeclined(refused)) return refuse("free_models_unavailable", "We can't help with this request.", 400);
    const failed = gravityFailed(refused);
    const passes = clearsByItself(refused);
    const reported = { status: refused.status, code: refused.code || `http_${refused.status}` };
    // Before the fallback's own wait: an answer Gravity gives another chat meanwhile must end the streak.
    if (passes) await keep(noteGravityFailure(env, "cloud.free_models.gravity_refused", reported, refused.status >= 500, Date.now()));
    const answer = failed || atCapacity(refused) ? await fallbackAfterGravity(failed ? "failed" : "busy") : null;
    // The fallback took the call, and DAEX pays for it: the owner still hears what is wrong at Gravity.
    if (failed && !passes && answer && !isUncovered(refused)) reportCloudFailure("cloud.free_models.gravity_refused", { ...reported, fallback: answer.ok });
    if (answer) return answer;
    return upstreamRefusal(refused, model, refuse, note, "gravity", fallbackEnabled, diagOf(outgoingBytes, estInputTokens), gravityCoverOutcome);
  }

  // Clear immediately on headers when a streak/failure was observed locally (so other chats resume right away);
  // otherwise piggyback `clearGravityStreakStatement` onto the post-call batch so any concurrent cross-isolate
  // failure streak is still cleared with 0 extra D1 round trips.
  const clearedOnHeaders = hadGravityStreak || route === "fallback-first" || hasLocalGravityFailureSince(env.DB, initialReadStartedAt);
  if (clearedOnHeaders) {
    await keep(noteGravityAnswered(env));
  }
  const charge = (usage: Record<string, unknown>) => keep((async () => {
    const at = Date.now();
    const chargePlan = chargeGravityCallPlan(env, userId, model.alias, usage, settings, at);
    const stmts = [...(chargePlan?.statements ?? []), ...(!clearedOnHeaders ? [clearGravityStreakStatement(env)] : [])];
    if (!stmts.length) return;
    const results = await env.DB.batch(stmts);
    if (chargePlan) {
      const mine = results[0]?.results?.[0] as { user_id: string; micros: number; gravity_micros: number } | undefined;
      finishGravityBarCharge(env, userId, chargePlan, mine, settings, at, (work) => { void keep(work); });
    }
  })());
  const record = (usage: Record<string, unknown>, answeredModel: unknown) => keep((async () => {
    const at = Date.now();
    const resolvedModel = typeof answeredModel === "string" ? answeredModel.slice(0, 120) : gravityModel;
    const usageStmts = recordUsageStatements(env, userId, chatId, resolvedModel, usage, at);
    const chargePlan = chargeGravityCallPlan(env, userId, model.alias, usage, settings, at);
    const stmts = [
      ...usageStmts,
      ...(chargePlan?.statements ?? []),
      ...(!clearedOnHeaders ? [clearGravityStreakStatement(env)] : []),
    ];
    const results = await env.DB.batch(stmts);
    if (chargePlan) {
      const mine = results[usageStmts.length]?.results?.[0] as { user_id: string; micros: number; gravity_micros: number } | undefined;
      finishGravityBarCharge(env, userId, chargePlan, mine, settings, at, (work) => { void keep(work); });
    }
  })());
  const { headers, streams } = relayHeaders(upstream);
  if (streams) {
    // An answer stopped before its usage still takes its request off the bar, by the request's size.
    const watched = watchedStream(upstream.body!, usageReader(), (found) => (found
      ? record(found.usage, found.model)
      : charge({ prompt_tokens: estInputTokens })), touchChat);
    return new Response(watched, { status: upstream.status, headers });
  }
  const relayed = relayPlain(await upstream.text(), upstream.status, headers);
  if (relayed.usage) await record(relayed.usage, relayed.model);
  else await charge({ prompt_tokens: estInputTokens });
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

/** The chat's id as OpenRouter gets it: scrambled, and not the one Gravity gets, so the two can't be matched. */
const ownKeySessionId = async (userId: string, chatId: string): Promise<string> => (await sha256Hex(`daex.free_models.session\0${userId}\0${chatId}`)).slice(0, 32);

/** A chat's id, never a launch's stand-in record (`launch:<id>`, in any case: SQLite's `like` ignores it). */
const isChatId = (chatId: string): boolean => ROW_ID.test(chatId) && !chatId.toLowerCase().startsWith(LAUNCH_VIEWER_PREFIX);

/** The stand-in record a person's ADE Cloud launch leaves until its chat reports itself. */
const LAUNCH_VIEWER_PREFIX = "launch:";
/** The user agent the iPhone app reports itself with (`hashedEmailFor` in `gravity.ts`). */
const IOS_APP_UA_PREFIX = "DAEX-iOS/";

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
  // The launch says a person watches only where one sent it: their phone, laptop or browser, never a computer of theirs here.
  if (await fromOwnComputer(env, userId, request, now)) return;
  const who = sponsoredRequester(request);
  if (!freeYesHolds(env, await startFreeModels(env, userId, who, now), who)) return;
  const ua = request.headers.get("user-agent")?.trim().slice(0, 512) || null;
  // The iPhone app (a native Apple client) says nothing of its tracking answer here: the
  // stand-in reads as that app with none, so no hashed email goes until the phone reports
  // the chat itself (`hashedEmailFor`).
  const iPhoneApp = /CFNetwork|Darwin/.test(ua ?? "");
  const datacenter = isVpsSlash48Asn(request) ? 2 : isDatacenterAsn(request) ? 1 : 0;
  await env.DB.prepare(`
    insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, os, tracking, country, region, seen_at, datacenter)
    select ?, ?, ?, ?, ?, null, ?, ?, ?, ?
    where exists (select 1 from cloud_free_model_consent where user_id = ? and ${FREE_YES_STORED_SQL})
    on conflict (user_id, chat_id) do update set ip = excluded.ip, ua = excluded.ua, os = excluded.os, tracking = null,
      country = excluded.country, region = excluded.region, seen_at = excluded.seen_at, datacenter = excluded.datacenter
  `).bind(
    userId, `${LAUNCH_VIEWER_PREFIX}${launchId}`, ip, iPhoneApp ? `${IOS_APP_UA_PREFIX}launch` : ua, iPhoneApp ? "ios" : null, who.country, who.region, now, datacenter,
    userId,
  ).run();
}

/**
 * Gives a chat nobody reported the newest launch stand-in of the account from
 * the last `LAUNCH_CLAIM_MS`, once: the record becomes the chat's, seen at the
 * claim, and no other chat can use it. True when this chat took one.
 */
async function claimLaunchViewer(env: GravityEnv, userId: string, chatId: string, now: number): Promise<boolean> {
  const launch = await env.DB.prepare(`
    select v.chat_id from cloud_free_model_viewers v
    where v.user_id = ? and v.chat_id glob 'launch:*' and v.seen_at >= ?
      and exists (
        select 1 from cloud_launches l
        where l.user_id = v.user_id and l.launch_id = substr(v.chat_id, 8)
          and l.instance_id is not null and l.state not in ('draft', 'failed', 'cancelled')
      )
    order by v.seen_at desc limit 1
  `).bind(userId, now - LAUNCH_CLAIM_MS).first<{ chat_id: string }>();
  if (!launch) return false;
  // From the claim on, the usual windows run: the chat's own reports keep it watched.
  const moved = await env.DB.prepare("update or ignore cloud_free_model_viewers set chat_id = ?, seen_at = ? where user_id = ? and chat_id = ?")
    .bind(chatId, now, userId, launch.chat_id).run();
  return (moved.meta?.changes ?? 0) > 0;
}

/** Whether someone has the chat open: a fresh record, or a running turn with a recent one. */
function watched(viewer: ViewerRow | null, chat: { last_at: number } | null, now: number): "active" | "background" | "unwatched" {
  if (!viewer?.ip) return "unwatched";
  if (now - viewer.seen_at <= VIEWER_FRESH_MS) return "active";
  return chat != null && now - chat.last_at <= RUNNING_TURN_MS && now - viewer.seen_at <= RUNNING_VIEWER_MS ? "background" : "unwatched";
}

/** Account-wide notice only. Each call checks the viewer of its own chat (`watched`). */
async function hasBackgroundTurn(env: GravityEnv, userId: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare(`
    select 1 from cloud_free_model_chats c join cloud_free_model_viewers v on v.user_id = c.user_id and v.chat_id = c.chat_id
    where c.user_id = ? and c.last_at >= ? and v.ip is not null and v.seen_at < ? and v.seen_at >= ? limit 1
  `).bind(userId, now - RUNNING_TURN_MS, now - VIEWER_FRESH_MS, now - RUNNING_VIEWER_MS).first();
  return row != null;
}

async function hasGravityRoom(
  env: GravityEnv,
  day: string,
  userId: string,
  meter?: Pick<FreeModelMeter, "no_fill_streak"> | null,
  unverified = false,
): Promise<boolean> {
  const limit = meter && sustainedZeroFill(meter)
    ? (unverified ? GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS : GRAVITY_ZERO_FILL_DAILY_CALLS)
    : GRAVITY_DAILY_REQUESTS;
  return (await countOf(env, day, userId, "fm_gravity")) < limit;
}

/** Explicit OpenAI-compatible fields forwarded to Gravity Inference; anything else is dropped. */
const GRAVITY_PASSED_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "top_k", "min_p", "stop", "seed",
  "frequency_penalty", "presence_penalty", "repetition_penalty", "response_format", "reasoning_effort", "include_reasoning",
  "reasoning", "logit_bias", "logprobs", "top_logprobs", "modalities", "stream",
] as const;

const isValidFunctionTool = (tool: unknown): boolean => {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  const record = tool as { type?: unknown; function?: unknown };
  if (record.type !== "function" || !record.function || typeof record.function !== "object" || Array.isArray(record.function)) return false;
  const name = (record.function as { name?: unknown }).name;
  return typeof name === "string" && name.trim().length > 0;
};

/**
 * The call as Gravity takes it: explicit allowlist of OpenAI-compatible fields,
 * its own model id, what it requires in place of anything the client sent for
 * them, valid function tools only (dropping empty `tools: []` and orphaned
 * `tool_choice`), deduplicated output token limit held to Gravity's, and usage
 * asked for on a stream (so the chat's next card can carry it).
 */
function gravityBody(body: Record<string, unknown>, gravityModel: string, required: { session_id: string; email_hash: string; user_ip: string }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of GRAVITY_PASSED_FIELDS) {
    if (body[field] !== undefined) out[field] = body[field];
  }
  if (Array.isArray(out.modalities) && out.modalities.includes("audio")) delete out.modalities;
  if (out.tools !== undefined) {
    const validTools = Array.isArray(out.tools) ? out.tools.filter(isValidFunctionTool) : [];
    if (validTools.length > 0) out.tools = validTools;
    else delete out.tools;
  }
  if (!out.tools) {
    delete out.tool_choice;
    delete out.parallel_tool_calls;
  }
  const hasMaxCompletion = typeof body.max_completion_tokens === "number" && Number.isFinite(body.max_completion_tokens);
  const hasMaxTokens = typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens);
  if (hasMaxCompletion) {
    out.max_completion_tokens = Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(body.max_completion_tokens as number)));
  } else if (hasMaxTokens) {
    out.max_tokens = Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(body.max_tokens as number)));
  }
  if (out.stream === true) {
    const options = body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options) ? body.stream_options as Record<string, unknown> : {};
    out.stream_options = { ...options, include_usage: true };
  }
  return { ...out, model: gravityModel, ...required };
}

/**
 * A call's tokens on the chat's row, and its usage in Gravity's ad `usage`
 * shape for the chat's next card (a Gravity call's only: `model` null for a
 * fallback call); the day's totals for the owner's report.
 */
function recordUsageStatements(env: GravityEnv, userId: string, chatId: string, model: string | null, usage: Record<string, unknown>, now: number): D1PreparedStatement[] {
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
  return [
    env.DB.prepare(`
      update cloud_free_model_chats set last_at = max(last_at, ?), input_tokens = input_tokens + ?, cached_input_tokens = cached_input_tokens + ?, output_tokens = output_tokens + ?,
        last_usage_json = coalesce(?, last_usage_json), last_usage_at = case when ? is null then last_usage_at else ? end
      where user_id = ? and chat_id = ?
    `).bind(now, inputTokens, cachedInputTokens, outputTokens, lastUsage, lastUsage, now, userId, chatId),
    meterTokensStatement(env, userId, Math.max(0, inputTokens - cachedInputTokens), now),
    add("fm_input_tokens", inputTokens),
    add("fm_cached_input_tokens", cachedInputTokens),
    add("fm_output_tokens", outputTokens),
  ];
}

async function recordUsage(env: GravityEnv, userId: string, chatId: string, model: string | null, usage: Record<string, unknown>, now: number): Promise<void> {
  await env.DB.batch(recordUsageStatements(env, userId, chatId, model, usage, now));
}

function contextExceeded(model: AdeFreeModel): Response {
  return openAiError(
    "context_length_exceeded",
    `This model's maximum context length is ${model.contextWindow} tokens. However, your messages resulted in more tokens. Please reduce the length of the messages.`,
    400,
  );
}

/** A context error, in any of the ways a provider says it. */
const CONTEXT_ERROR = /context[\s_-]*(length|window|size)|maximum context|max[\s_-]*model[\s_-]*len|sequence[\s_-]*length|too many tokens|token[\s_-]*limit|prompt is too long|input is too long|exceeds?\s+(the\s+)?(model'?s?\s+)?(max(imum)?\s+)?(context|token|input|sequence)\s*(length|limit|window|size)?|max_tokens.*too large/i;

type InvalidRequestDiag = {
  bytes: number;
  estTokens: number;
  messageCount: number;
  toolCount: number;
  hasAttachments: boolean;
  stream: boolean;
};

const bytesBucket = (bytes: number): string =>
  bytes < 16 * 1024 ? "<16KB" : bytes < 64 * 1024 ? "16-64KB" : bytes < 256 * 1024 ? "64-256KB" : bytes < 1024 * 1024 ? "256KB-1MB" : ">1MB";

const tokensBucket = (tokens: number): string =>
  tokens < 16_000 ? "<16k" : tokens < 64_000 ? "16-64k" : tokens < 128_000 ? "64-128k" : tokens < 256_000 ? "128-256k" : ">256k";

const classifyInvalidReason = (code: string, message: string): string => {
  const text = `${code} ${message}`;
  if (CONTEXT_ERROR.test(text)) return "context";
  if (/tool|function_call/i.test(text)) return "tools";
  if (/message|role|content/i.test(text)) return "messages";
  if (/schema|json|parameter|invalid_type|required/i.test(text)) return "schema";
  if (/policy|safety|moderation/i.test(text)) return "policy";
  return "other";
};

/**
 * An upstream's refusal as DAEX's. A busy response or a Retry-After can stay a 429;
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
  diag?: InvalidRequestDiag,
  gravityCoverOutcome?: GravityCoverOutcome,
): Response {
  const { status, code, message } = refusal;
  const detail: RefusalDetail = { scope: "upstream", upstream };
  const refuse = (refusedCode: CloudFreeModelsErrorCode, words?: string, refusedStatus?: number): Response => refuseAny(refusedCode, words, refusedStatus, detail);
  if (atCapacity(refusal)) {
    note("provider_rate_limited", 429, detail);
    return openAiError("provider_rate_limited", "The model's provider is busy. Try again in a moment.", 429, "rate_limit_error");
  }
  if (status === 429 && refusal.retryAfterMs != null) {
    return retryAfter(refuse("free_models_limit", BUSY_MESSAGE, 429), refusal.retryAfterMs);
  }
  if (status === 429) return refuse("free_models_limit", "You've reached DAEX Free Models' limit for now. Try again later.");
  if (status === 403 && code === GRAVITY_COUNTRY) return refuse("free_models_country", countryRefusalMessage(fallbackEnabled));
  if (status === 413) return refuse("free_models_too_large");
  if ((status === 400 || status === 422) && CONTEXT_ERROR.test(`${code} ${message}`)) {
    if (diag) {
      logCloud("cloud.free_models.upstream_invalid_request", {
        upstream, model: model.alias, status, reasonClass: "context",
        bytesBucket: bytesBucket(diag.bytes), tokensBucket: tokensBucket(diag.estTokens),
        messageCount: diag.messageCount, toolCount: diag.toolCount, hasAttachments: diag.hasAttachments, stream: diag.stream,
      });
    }
    return contextExceeded(model);
  }
  // A field ADE should have sent is ADE's to fix; so is any status but a request Gravity found wrong
  // (a key refused, the account suspended, 424's do-not-retry, Gravity down).
  const ours = /^(session_id|email_hash|user_ip)_required$|^invalid_user_ip$/.test(code);
  if (ours || modelGone(refusal) || (status !== 400 && status !== 422)) {
    // Gravity down is reported by rate, where it was found (`noteGravityFailure`).
    if (upstream === "fallback" || !clearsByItself(refusal)) {
      const coverDetail = upstream === "gravity" && isUncovered(refusal) && gravityCoverOutcome
        ? { gravityCoverOutcome }
        : undefined;
      reportCloudFailure(`cloud.free_models.${upstream}_refused`, { status, code: code || `http_${status}` }, "cloud", coverDetail);
    }
    return refuse("free_models_unavailable");
  }
  if (diag) {
    logCloud("cloud.free_models.upstream_invalid_request", {
      upstream, model: model.alias, status, reasonClass: classifyInvalidReason(code, message),
      bytesBucket: bytesBucket(diag.bytes), tokensBucket: tokensBucket(diag.estTokens),
      messageCount: diag.messageCount, toolCount: diag.toolCount, hasAttachments: diag.hasAttachments, stream: diag.stream,
    });
  }
  if (upstream === "fallback" || /gravity|openrouter/i.test(message)) return refuse("free_models_unavailable", undefined, 400);
  // A request Gravity found wrong (a tool's schema, a parameter): its words help, with anything key-like cut out.
  const words = message.replace(/gr_inf_[A-Za-z0-9_-]+/g, "[key]").replace(/\s+/g, " ").trim().slice(0, 300);
  return refuse("free_models_unavailable", words ? `DAEX Free Models couldn't run this request: ${words}` : undefined, 400);
}
