import { BRAND } from "../../../shared/brand";
import {
  ADE_FREE_MODELS_CONNECT_GITHUB_CODE,
  ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL,
  ADE_FREE_MODELS_NO_ADS_CODE,
  ADE_FREE_MODELS_PLAN_REQUIRED_CODE,
  ADE_FREE_MODELS_REFUSAL_CODE,
  adeFreeModelsHeldPresentation,
  adeFreeNextReset,
  adeFreeResetTime,
} from "../../../shared/adeFreeModels";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";

/**
 * The ADE Free Models refusals a chat can't fix by retrying alone
 * (`CloudFreeModelsErrorCode`): the account server's OpenAI-shaped error
 * reaches the transcript through OpenCode as its message (and, where OpenCode
 * keeps it, its code), so both are read. Any machine, any chat: the words are
 * the server's.
 * - `consent`: ads are off for the account (a no, or no yes yet where one is
 *   needed first): turning them on sends the same message again.
 * - `tracking`: only the watching iPhone can fix it, never the terms sheet.
 * - `locked`: the GitHub rule holds them; a card (no charge) unlocks them.
 * - `no_cards`: a long stretch of work with no ad asked for; a message sent
 *   with the chat on screen asks for one and lets them run again.
 * - `no_ads`: ads were asked for and none could be served on this connection,
 *   time after time, so the models only ads pay for stop; another model runs.
 * - `connect_github`: an account with neither GitHub nor a card used its
 *   smaller day of these models. GitHub opens the whole day; others still run.
 * - `used_up`: the account's day of these models is used; every one stops until
 *   midnight UTC, so the way on is another model.
 * - `metered_day_used`: the account's daily metered allowance is used, while
 *   0%-bar hosted models (DeepSeek V4.1 Flash / GLM 5.3 Flash) remain available.
 * - `model_day_over`: this model's day is over for everyone on DAEX's key, or
 *   the account's day at Gravity is; another model runs until midnight UTC.
 * - `other`: any other `free_models_*` refusal (turned off, a country, the
 *   busy limit…): the server's own sentence, under a short title.
 */
export type AdeFreeModelsRefusal = "consent" | "tracking" | "locked" | "no_cards" | "no_ads" | "no_ads_all" | "connect_github" | "network_limit" | "used_up" | "metered_day_used" | "model_day_over" | "plan_required" | "too_large" | "other";

/** Whether an ad shown now can end the refusal, so its failed turn still asks for one (`sponsoredTurn.ts`). */
export const adeFreeModelsRefusalWantsAd = (refusal: AdeFreeModelsRefusal | null): boolean => refusal === "no_cards" || refusal === "no_ads" || refusal === "no_ads_all";

/** The recovery card's title, in a thread and above the prompt box. */
export const FREE_MODELS_ADS_OFF_TITLE = "Ads are off";
/** Under the card, when a retry stopped because ads are still off. */
export const FREE_MODELS_ADS_OFF_RETRY_MESSAGE = "Ads are still off, so the message was not sent.";

const LOCKED = [
  /free_models_locked/,
  /to unlock (?:ADE|DAEX) Free Models/i,
  /(?:ADE|DAEX) Free Models (?:need a GitHub account|are locked|unlock (?:on |when |once ))/i,
  /already unlocked (?:ADE|DAEX) Free Models/i,
];
const NO_CARDS = [/free_models_no_cards/, /(?:ADE|DAEX) Free Models are paid for by the (?:sponsored cards|ads)/i];
/** The server's sentence for the full day (`DAY_USED_MESSAGE`); the minute's limits carry the same code. */
const USED_UP = /used today's (?:ADE|DAEX) Free Models/i;
/** The server's partial-exhaustion sentence when metered models hit 0% while DeepSeek/GLM remain available (`free_models_limit`). */
const METERED_DAY_USED = /used today's allowance for this model/i;
/** Its sentences for a day over for some models only (`FLEET_DAY_USED_MESSAGE`, `FLEET_DAY_USED_ALL_MODELS_MESSAGE`, `GRAVITY_DAY_USED_MESSAGE`). */
const MODEL_DAY_OVER = /(comes back|resets) at midnight UTC/i;

const NO_ADS_SENTENCE = /(?:can't|unable to) serve ads on this connection|ads aren't loading on this connection/i;
const NO_ADS_ALL_SENTENCE = /so (?:ADE|DAEX) Free Models are paused/i;
const NETWORK_LIMIT_SENTENCE = /network has reached its limit for unverified (?:(?:ADE|DAEX) Free Models )?accounts|unverified accounts are using this network/i;
const CONNECT_GITHUB_SENTENCE = /used the smaller daily limit for (?:this model|these models)/i;
const TOO_LARGE_SENTENCE = /free_models_too_large|too (?:long|large) for (?:ADE|DAEX) Free Models/i;

export function adeFreeModelsRefusalOf(...texts: Array<string | null | undefined>): AdeFreeModelsRefusal | null {
  const text = texts.filter((part): part is string => typeof part === "string" && part.length > 0).join("\n");
  if (!text) return null;
  // Recover ad-fill and network/GitHub limits even when OpenCode drops the code and the sentence omits "Free Models".
  if (text.includes(ADE_FREE_MODELS_NO_ADS_CODE) || NO_ADS_SENTENCE.test(text)) {
    return NO_ADS_ALL_SENTENCE.test(text) ? "no_ads_all" : "no_ads";
  }
  if (NETWORK_LIMIT_SENTENCE.test(text)) return "network_limit";
  if (text.includes(ADE_FREE_MODELS_CONNECT_GITHUB_CODE) || CONNECT_GITHUB_SENTENCE.test(text)) return "connect_github";
  if (TOO_LARGE_SENTENCE.test(text)) return "too_large";
  if (!/free.?models/i.test(text)) {
    // OpenCode may forward the server's partial-exhaustion sentence without the `free_models_limit` code.
    if (METERED_DAY_USED.test(text) && MODEL_DAY_OVER.test(text)) return "metered_day_used";
    return null;
  }
  if (/(?:ADE|DAEX) Free Models need tracking allowed/i.test(text)) return "tracking";
  if (text.includes("free_models_consent")
    || /couldn't read your account's email when you turned on (?:ADE|DAEX) Free Models/i.test(text)
    || /Turn on (?:ADE|DAEX) Free Models (?:in (?:ADE|DAEX) )?first/i.test(text)) return "consent";
  if (LOCKED.some((pattern) => pattern.test(text))) return "locked";
  if (NO_CARDS.some((pattern) => pattern.test(text))) return "no_cards";
  if (text.includes(ADE_FREE_MODELS_PLAN_REQUIRED_CODE)) return "plan_required";
  if (USED_UP.test(text)) return "used_up";
  if (METERED_DAY_USED.test(text)) return "metered_day_used";
  if (MODEL_DAY_OVER.test(text)) return "model_day_over";
  if (ADE_FREE_MODELS_REFUSAL_CODE.test(text)) return "other";
  return null;
}

/** The transcript's card for each refusal: a short title, then what to know and the way out. `at`: when the turn failed. */
export function adeFreeModelsRefusalPresentation(refusal: AdeFreeModelsRefusal, technicalDetail: string, serverMessage = "", at = Date.now()): ChatErrorPresentation {
  const message = serverMessage.trim();
  switch (refusal) {
    case "tracking":
      return { title: "Allow tracking on the iPhone", body: ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL, technicalDetail };
    case "consent":
      return {
        ...(/couldn't read your account's email/i.test(message)
          ? { title: `${BRAND.NAME} Free Models can't run yet`, body: message }
          : { title: FREE_MODELS_ADS_OFF_TITLE, body: `Ads pay for ${BRAND.NAME} Free Models. Turn ads on to resend this message, or switch models.` }),
        technicalDetail,
      };
    case "used_up":
      return {
        title: `You've used today's ${BRAND.NAME} Free Models`,
        body: `They reset at ${adeFreeResetTime(adeFreeNextReset(at))}. Switch to another model to keep going in this chat.`,
        technicalDetail,
      };
    case "metered_day_used":
      return {
        title: "Daily free limit reached",
        body: `Resets at ${adeFreeResetTime(adeFreeNextReset(at))}. Keep coding right now with DeepSeek or GLM, or switch to another model.`,
        technicalDetail,
      };
    case "locked":
      return {
        title: `${BRAND.NAME} Free Models are locked`,
        body: message && !/Check your account in (?:ADE|DAEX) for details/i.test(message)
          ? message
          : "Connect a GitHub account (at least 30 days old) or add a card (no charge) to unlock them. This chat is kept; retry once they're unlocked.",
        technicalDetail,
      };
    case "no_cards":
      return {
        title: `${BRAND.NAME} Free Models are paused`,
        body: `Ads pay for these models, and none was asked for during a long stretch of work. Send a message with this chat on screen to bring them back.`,
        technicalDetail,
      };
    // The server's own sentence says what happened and names the way out.
    case "no_ads":
    case "no_ads_all":
    case "connect_github":
    case "network_limit": {
      const code = refusal === "no_ads" || refusal === "no_ads_all" ? ADE_FREE_MODELS_NO_ADS_CODE : ADE_FREE_MODELS_CONNECT_GITHUB_CODE;
      const held = adeFreeModelsHeldPresentation({ code, message });
      const fallbackTitle = refusal === "no_ads_all"
        ? `${BRAND.NAME} Free Models are paused`
        : refusal === "network_limit"
          ? "This network's free limit is reached"
          : refusal === "no_ads"
            ? "This model needs ads"
            : "Free model limit reached";
      return { title: held?.title || fallbackTitle, body: message, technicalDetail };
    }
    case "model_day_over":
      // The reset in the person's own time, as the day's card above says it.
      return { title: "Today's free use is over", body: message.replace(MODEL_DAY_OVER, `$1 at ${adeFreeResetTime(adeFreeNextReset(at))}`), technicalDetail };
    case "plan_required": {
      const held = adeFreeModelsHeldPresentation({ code: ADE_FREE_MODELS_PLAN_REQUIRED_CODE, message });
      return {
        title: held?.title ?? `Included with ${BRAND.NAME} Plus`,
        body: message || `This free model is included with ${BRAND.NAME} Plus (with 2× the daily allowance). Upgrade to unlock it, or switch to an available ${BRAND.NAME} Free Model.`,
        technicalDetail,
      };
    }
    case "too_large":
      return {
        title: `This chat is too long for ${BRAND.NAME} Free Models`,
        body: message || "Compact it, start a new chat, or switch to your own provider.",
        technicalDetail,
      };
    case "other":
      return message
        ? { title: `${BRAND.NAME} Free Models can't answer right now`, body: message, technicalDetail }
        : { title: `${BRAND.NAME} Free Models didn't answer`, body: "Try again in a moment.", technicalDetail };
  }
}
