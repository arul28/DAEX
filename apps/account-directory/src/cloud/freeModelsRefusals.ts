import {
  ADE_FREE_MODELS_CONNECT_GITHUB_REFUSAL,
  ADE_FREE_MODELS_NO_ADS_REFUSAL,
  ADE_FREE_MODELS_PLAN_REQUIRED_REFUSAL,
} from "../../../desktop/src/shared/adeFreeModels";
import type { FreeModelsRefusalCode, FreeModelsRefusalScope } from "./analytics";
import type { CloudFreeModelsErrorCode } from "./contract";
import { json } from "./http";

/**
 * How DAEX Free Models say no (`freeModels.ts`): OpenAI-shaped errors with
 * DAEX's words and a `CloudFreeModelsErrorCode`, or a 429 OpenCode waits out.
 */

/** An answer as an OpenAI error, which OpenCode shows as it is. */
export const openAiError = (code: string, message: string, status: number, type = "invalid_request_error"): Response =>
  json({ error: { message, type, code } }, status);

const COUNTRY_INFERENCE_ONLY_MESSAGE = "DAEX Free Models aren't available in your country right now.";
const COUNTRY_WITH_FALLBACK_MESSAGE = "DAEX Free Models are available only in the US, Canada, the UK, and Australia for now.";
export const countryRefusalMessage = (fallbackExpanded: boolean): string =>
  (fallbackExpanded ? COUNTRY_WITH_FALLBACK_MESSAGE : COUNTRY_INFERENCE_ONLY_MESSAGE);

const MESSAGES: Record<CloudFreeModelsErrorCode, string> = {
  free_models_off: "DAEX Free Models aren't available right now.",
  free_models_consent: "Turn on DAEX Free Models in DAEX first.",
  free_models_country: COUNTRY_INFERENCE_ONLY_MESSAGE,
  free_models_not_watched: "DAEX Free Models run only while you have this chat open in DAEX. Open the chat to continue.",
  free_models_limit: "You've used DAEX Free Models a lot in a short time. Try again in a minute.",
  free_models_unknown_model: "That isn't one of the DAEX Free Models.",
  free_models_too_large: "This chat is too large for DAEX Free Models. Compact it, start a new chat, or reduce attachment size.",
  free_models_unavailable: "DAEX Free Models couldn't answer just now. Try again soon.",
  free_models_locked: "DAEX Free Models are locked. Check your account in DAEX for details.",
  // Its opening words are how older apps know this refusal (`adeFreeModelsRefusal.ts`, the iPhone's `CloudSponsored.swift`): keep them.
  free_models_no_cards: "DAEX Free Models are paid for by the ads in your chats. They are paused because no ad was asked for during a long stretch of work. Send a message with this chat on screen in DAEX: the ad it asks for brings them back.",
  free_models_no_ads: ADE_FREE_MODELS_NO_ADS_REFUSAL,
  free_models_plan_required: ADE_FREE_MODELS_PLAN_REQUIRED_REFUSAL,
  free_models_connect_github: ADE_FREE_MODELS_CONNECT_GITHUB_REFUSAL,
};
export const STATUS: Record<CloudFreeModelsErrorCode, number> = {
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
  free_models_no_ads: 403,
  free_models_plan_required: 403,
  free_models_connect_github: 403,
};

/** Which rule refused, where the code alone doesn't say (`captureFreeModelsRefusal`). */
export type RefusalDetail = { scope: FreeModelsRefusalScope; upstream?: "gravity" | "fallback" };
export type Refuse = (code: CloudFreeModelsErrorCode, message?: string, status?: number, detail?: RefusalDetail) => Response;

/** The scope of a refusal no call site named: the rules before any limit, the pause, the day, or an upstream's failure. */
export function defaultScope(code: FreeModelsRefusalCode, status: number): FreeModelsRefusalScope {
  if (code === "free_models_no_cards") return status === 429 ? "slowed" : "paused";
  if (code === "free_models_no_ads") return "no_ads";
  if (code === "free_models_connect_github") return "unverified_daily";
  if (code === "free_models_limit") return "daily";
  if (code === "free_models_unavailable" || code === "provider_rate_limited") return "upstream";
  return "gate";
}

export const refusal = (code: CloudFreeModelsErrorCode, message = MESSAGES[code], status = STATUS[code]): Response => openAiError(code, message, status);

/**
 * A refusal as a 429 OpenCode waits out: `retry-after` is the seconds until
 * the next minute, when the minute's windows (`takeRequest`) start over, so
 * the turn goes on, slowly, while the person watches.
 */
export function untilNextMinute(answer: Response, now: number): Response {
  return retryAfter(answer, Math.max(1_000, Math.floor(now / 60_000) * 60_000 + 60_000 - now));
}

/** A refusal as a 429 OpenCode sends again after `waitMs`. */
export function retryAfter(answer: Response, waitMs: number): Response {
  const headers = new Headers(answer.headers);
  headers.set("retry-after", String(Math.ceil(waitMs / 1000)));
  headers.set("retry-after-ms", String(waitMs));
  return new Response(answer.body, { status: 429, headers });
}

// What the limits say. The 429s' are short: the desktop's retry row shows them with the wait after them ("… Next try in 37 s.").

/** A slowed account's (`free_models_no_cards`). */
export const SLOWED_MESSAGE = "DAEX Free Models are slowed because no ad was asked for during a long stretch of work. Keep this chat on screen in DAEX; after this reply, your next message there brings back full speed.";
export const BACKGROUND_SLOWED_MESSAGE = "Running at a slower pace while this chat is in the background. Open this chat in DAEX to return to full speed.";
export const USER_SLOWED_MESSAGE = "You're temporarily slowed down due to heavy use. Please wait a moment.";
export const MODEL_DAY_USED_MESSAGE = "You've used today's allowance for this model. It resets at midnight UTC. DeepSeek V4.1 Flash and GLM 5.3 Flash are still available right now.";
/** The account's minute (`free_models`). */
export const ACCOUNT_MINUTE_MESSAGE = "DAEX Free Models are at this account's limit for the minute.";
/** The account's daily bar is used up. Apps show the reset in the person's own time beside it. */
export const DAY_USED_MESSAGE = "You've used today's DAEX Free Models. They come back at midnight UTC.";
/** The account's day at Gravity is used, and its calls there may not run on DAEX's key. Its bar may have room for the other models. */
export const GRAVITY_DAY_USED_MESSAGE = "You've reached today's limit for DeepSeek and GLM in DAEX Free Models. It resets at midnight UTC.";
/** Every account's minute together (`free_models_all`). */
export const BUSY_MESSAGE = "DAEX Free Models are busy.";
/** Every account's day on DAEX's own key is used up, for a model only that key runs. DeepSeek and GLM go on where Gravity runs them. */
export const FLEET_DAY_USED_MESSAGE = "DAEX has given out all of today's free use of this model. It comes back at midnight UTC. Until then, switch to DeepSeek, GLM, or another provider you already have an account for.";
/** The same for a viewer where every model runs on that key, so there is no DeepSeek or GLM to switch to. */
export const FLEET_DAY_USED_ALL_MODELS_MESSAGE = "DAEX has given out all of today's free use of this model. It comes back at midnight UTC. Until then, switch to another provider you already have an account for.";
/** `free_models_connect_github` where every model runs on DAEX's own key, so there is no DeepSeek or GLM to switch to. */
export const CONNECT_GITHUB_ALL_MODELS_MESSAGE = "You've used the smaller daily limit for these models. It resets at midnight UTC. Connect a GitHub account at least 30 days old in Settings to raise it, or switch to another provider you already have an account for.";
/** Too many unverified accounts or calls on one network (`unverifiedLimit`). */
export const NETWORK_LIMIT_MESSAGE = "This network has reached its limit for unverified DAEX Free Models accounts. Connect a GitHub account at least 30 days old in Settings to keep using DAEX Free Models, or switch to another provider you already have an account for.";
/** Every Free Model paused because the account's connection has sustained zero ad fill (`noAdsHere` / `sustainedZeroFill`). */
export const NO_ADS_ALL_MODELS_MESSAGE = "We can't serve ads on this connection right now, so DAEX Free Models are paused. Turn off a VPN or ad blocker and try again in about 15 minutes, or switch to another provider you already have an account for.";
/** Gravity-hosted models slowed after 200 calls with zero ad fill (`noAdsHere` + slowed meter). */
export const NO_ADS_SLOWED_MESSAGE = "Running slower because ads aren't loading on this connection. Turn off a VPN or ad blocker to return to full speed.";
/** The turn's own ad request is still with Gravity: its answer decides a `free_models_no_ads`. */
export const AD_CHECK_MESSAGE = "Checking for an ad to pay for this model.";
export const AD_CHECK_WAIT_SECONDS = 3;
/** A yes, or a chat reported open, from one of the account's own DAEX Cloud computers. */
export const OWN_COMPUTER_CONSENT_MESSAGE = "Turn on DAEX Free Models in DAEX on your own phone or computer. A DAEX Cloud computer can't turn them on for you.";
