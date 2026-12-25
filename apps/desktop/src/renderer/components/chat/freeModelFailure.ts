import type { AgentChatEvent } from "../../../shared/types";
import { adeFreeModelsRefusalOf, adeFreeModelsRefusalPresentation, type AdeFreeModelsRefusal } from "./adeFreeModelsRefusal";
import {
  isFreeModelId,
  OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL,
  OPENCODE_ZEN_FREE_RATE_LIMITED_DETAIL,
  OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL,
} from "../../../shared/freeModels";
import { getModelById } from "../../../shared/modelRegistry";

export {
  OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL,
  OPENCODE_ZEN_FREE_RATE_LIMITED_DETAIL,
  OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL,
};

const FREE_MODEL_ERROR_DETAILS = new Set<string>([
  OPENCODE_ZEN_FREE_RATE_LIMITED_DETAIL,
  OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL,
  OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL,
]);

export type FreeModelFailureKind = "rate_limit" | "allowance" | "unavailable" | "error";

export function isFreeModelErrorDetail(detail: string | null | undefined): boolean {
  return typeof detail === "string" && FREE_MODEL_ERROR_DETAILS.has(detail);
}

/**
 * True when a chat turn error happened on a free model and should render the
 * friendly inline recovery card ("Try another free model" + quick provider
 * sign-in links) instead of a stark single-line error.
 *
 * Leaves every DAEX Free Models refusal but `"used_up"` (the server's sentence
 * and its own way out: `TurnFailureCard`) as well as disk-full / budget / auth
 * errors on their dedicated flows.
 */
export function isFreeModelFailureEvent(
  event: Extract<AgentChatEvent, { type: "error" }>,
  turnModelId?: string | null,
  freeModelsRefusal?: AdeFreeModelsRefusal | null,
): boolean {
  if (freeModelsRefusal && freeModelsRefusal !== "used_up") return false;
  const errorInfo = typeof event.errorInfo === "object" ? event.errorInfo : undefined;
  if (errorInfo?.code === "disk_full") return false;
  if (isFreeModelErrorDetail(event.detail)) return true;
  if (freeModelsRefusal === "used_up") return true;
  const errorCategory = errorInfo?.category;
  if (errorCategory === "budget" || errorCategory === "auth") return false;
  return isFreeModelId(turnModelId);
}

/** `free_models_limit` is the day's code and also the minute's: these sentences pass in a moment. */
const PASSES_SOON = /minute|busy|for now/;

/** `at`: when the turn failed, for the time the day resets. */
export function classifyFreeModelFailure(
  event: Extract<AgentChatEvent, { type: "error" }>,
  modelLabel?: string | null,
  at = Date.now(),
): {
  kind: FreeModelFailureKind;
  headline: string;
  summary: string;
} {
  const rawModel = modelLabel?.trim()
    || (typeof event.errorInfo === "object" ? event.errorInfo?.model?.trim() : "")
    || "";
  const resolvedName = rawModel ? (getModelById(rawModel)?.displayName ?? rawModel) : "";
  const modelName = resolvedName || "This free model";
  const detail = event.detail ?? "";
  const lower = `${event.message} ${detail}`.toLowerCase();

  // A day of DAEX Free Models that is over says so in the words of its own card, with the time it resets.
  const refusal = adeFreeModelsRefusalOf(detail, event.message);
  if (refusal === "used_up" || refusal === "model_day_over") {
    const day = adeFreeModelsRefusalPresentation(refusal, "", event.message, at);
    return { kind: "allowance", headline: day.title, summary: day.body };
  }
  if (
    detail === OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL
    || lower.includes("free allowance")
    || lower.includes("used up")
    || lower.includes("used today's")
    || lower.includes("today's limit")
    || (detail === "free_models_limit" && !PASSES_SOON.test(lower))
  ) {
    return {
      kind: "allowance",
      headline: resolvedName
        ? `Free allowance reached for ${resolvedName}`
        : "Free allowance reached for this free model",
      summary: "Switch to another free model right away, or sign in with your own provider for dedicated capacity.",
    };
  }
  if (
    detail === OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL
    || lower.includes("model not found")
    || lower.includes("no longer available")
    || lower.includes("model_unavailable")
    || lower.includes("providermodelnotfounderror")
  ) {
    return {
      kind: "unavailable",
      headline: `${modelName} isn't available right now`,
      summary: "Free models rotate from time to time. Try another live free model or sign in with your own provider.",
    };
  }
  if (
    detail === OPENCODE_ZEN_FREE_RATE_LIMITED_DETAIL
    || (typeof event.errorInfo === "object" && event.errorInfo?.category === "rate_limit")
    || lower.includes("rate limit")
    || lower.includes("429")
    || lower.includes("too many requests")
    || lower.includes("at capacity")
  ) {
    return {
      kind: "rate_limit",
      headline: `${modelName} is busy right now`,
      summary: "Free models share capacity and can temporarily fill up. Try another free model, or sign in with your own provider.",
    };
  }
  return {
    kind: "error",
    headline: `${modelName} couldn't finish this reply`,
    summary: "Free models can occasionally hiccup or time out. Try another free model, retry, or sign in with your own provider.",
  };
}
