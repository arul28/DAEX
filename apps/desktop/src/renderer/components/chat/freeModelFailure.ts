import { BRAND } from "../../../shared/brand";
import type { AgentChatEvent } from "../../../shared/types";
import type { AdeFreeModelsRefusal } from "./adeFreeModelsRefusal";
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

export type FreeModelFailureKind = "rate_limit" | "allowance" | "unavailable" | "context_too_long" | "request_too_large" | "error";

export function isFreeModelErrorDetail(detail: string | null | undefined): boolean {
  return typeof detail === "string" && FREE_MODEL_ERROR_DETAILS.has(detail);
}

/**
 * True when a chat turn error happened on a free model and should render the
 * friendly inline recovery card ("Try another free model" + quick provider
 * sign-in links) instead of a stark single-line error.
 *
 * Leaves the DAEX Free Models refusals with one way out of their own (the
 * server's sentence: `TurnFailureCard`) as well as disk-full / budget / auth
 * errors on their dedicated flows.
 */
export function isFreeModelFailureEvent(
  event: Extract<AgentChatEvent, { type: "error" }>,
  turnModelId?: string | null,
  freeModelsRefusal?: AdeFreeModelsRefusal | null,
): boolean {
  const recoverableHere = freeModelsRefusal === "consent"
    || freeModelsRefusal === "used_up"
    || freeModelsRefusal === "metered_day_used"
    || freeModelsRefusal === "plan_required"
    || freeModelsRefusal === "too_large";
  if (freeModelsRefusal && !recoverableHere) return false;
  const errorInfo = typeof event.errorInfo === "object" ? event.errorInfo : undefined;
  if (errorInfo?.code === "disk_full") return false;
  if (isFreeModelErrorDetail(event.detail)) return true;
  if (recoverableHere) return true;
  const errorCategory = errorInfo?.category;
  if (errorCategory === "budget" || errorCategory === "auth") return false;
  return isFreeModelId(turnModelId);
}

export function classifyFreeModelFailure(
  event: Extract<AgentChatEvent, { type: "error" }>,
  modelLabel?: string | null,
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

  if (
    detail === "free_models_too_large"
    || lower.includes("free_models_too_large")
    || /too (?:long|large) for (?:ade|daex) free models/i.test(lower)
  ) {
    return {
      kind: "request_too_large",
      headline: `This chat is too long for ${BRAND.NAME} Free Models`,
      summary: "Compact it, start a new chat, or switch to your own provider.",
    };
  }
  if (
    lower.includes("context_length_exceeded")
    || lower.includes("maximum context")
    || lower.includes("context length")
    || lower.includes("prompt is too long")
    || lower.includes("too many tokens")
  ) {
    return {
      kind: "context_too_long",
      headline: resolvedName ? `This chat is too long for ${resolvedName}` : "This chat is too long for this model",
      summary: "Compact it, start a new chat, or switch to another model.",
    };
  }
  if (
    detail === OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL
    || lower.includes("free allowance")
    || lower.includes("used up")
    // Everyone's day on one DAEX Free Model, when only the server's sentence came through, without its code.
    || lower.includes("all of today's free use")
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
