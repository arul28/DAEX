import {
  OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL,
  pickOpenCodeZenFallbackModelId,
} from "../../../shared/freeModels";
import { getLiveOpenCodeZenFreeModelIds } from "../../../shared/modelRegistry";
import { openCodeUsageLimit } from "./openCodeEventMapper";

export { OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL };
export const OPENCODE_ZEN_MAX_AUTO_FALLBACKS_PER_TURN = 2;

const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const MODEL_UNAVAILABLE_COOLDOWN_MS = 30 * 60_000;
const MAX_COOLDOWN_ENTRIES = 64;

export type OpenCodeZenFallbackReason = "model_unavailable" | "rate_limit";

type UnhealthyEntry = {
  until: number;
  reason: OpenCodeZenFallbackReason;
};

const unhealthyZenModels = new Map<string, UnhealthyEntry>();

const MODEL_UNAVAILABLE_RE =
  /providermodelnotfounderror|model[_\s-]?not[_\s-]?found|model[^\n]{0,40}\b(?:not available|no longer available|unavailable|deprecated|does not exist|not found|unknown|unsupported)\b|invalid model|no such model/i;

const RATE_LIMIT_RE =
  /\b429\b|rate[\s_-]*limit|too many requests|free usage limit|quota exceeded/i;

function errorTextOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const parts: string[] = [];
  const rec = error as Record<string, unknown>;
  if (typeof rec.name === "string") parts.push(rec.name);
  if (typeof rec.code === "string") parts.push(rec.code);
  if (typeof rec.message === "string") parts.push(rec.message);
  if (rec.data && typeof rec.data === "object") {
    const data = rec.data as Record<string, unknown>;
    if (typeof data.message === "string") parts.push(data.message);
    if (typeof data.responseBody === "string") parts.push(data.responseBody.slice(0, 500));
  }
  return parts.join(" ");
}

function statusCodeOf(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const rec = error as Record<string, unknown>;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.status === "number") return rec.status;
  if (rec.data && typeof rec.data === "object") {
    const status = (rec.data as Record<string, unknown>).statusCode ?? (rec.data as Record<string, unknown>).status;
    if (typeof status === "number") return status;
  }
  return null;
}

export function isOpenCodeZenModelUnavailableError(error: unknown): boolean {
  const text = errorTextOf(error);
  if (MODEL_UNAVAILABLE_RE.test(text)) return true;
  const status = statusCodeOf(error);
  return (status === 404 || status === 410) && /\bmodel\b/i.test(text);
}

/**
 * Classifies whether a failed OpenCode Zen free-model error qualifies for
 * trying another live Zen free model (`model_unavailable` or `rate_limit`).
 */
export function openCodeZenFallbackReason(
  error: unknown,
  options?: { isRateLimitCapped?: boolean },
): OpenCodeZenFallbackReason | null {
  if (options?.isRateLimitCapped) return "rate_limit";
  // OpenCode Go is active, so OpenCode refuses every free model, not only this one.
  if ((error as { type?: unknown } | null)?.type === "provider.go-active") return null;
  const usageLimit = openCodeUsageLimit(error);
  if (usageLimit?.kind === "free-allowance") return "rate_limit";
  const status = statusCodeOf(error);
  if (status === 429) return "rate_limit";
  const text = errorTextOf(error);
  if (isOpenCodeZenModelUnavailableError(error)) return "model_unavailable";
  if (RATE_LIMIT_RE.test(text)) return "rate_limit";
  return null;
}

function pruneExpired(now: number): void {
  for (const [id, entry] of unhealthyZenModels) {
    if (entry.until <= now) unhealthyZenModels.delete(id);
  }
}

export function markOpenCodeZenModelUnhealthy(
  modelId: string,
  reason: OpenCodeZenFallbackReason,
  now = Date.now(),
): void {
  const id = modelId.trim();
  if (!id) return;
  pruneExpired(now);
  const ttl = reason === "model_unavailable" ? MODEL_UNAVAILABLE_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS;
  unhealthyZenModels.set(id, { until: now + ttl, reason });
  while (unhealthyZenModels.size > MAX_COOLDOWN_ENTRIES) {
    const oldest = unhealthyZenModels.keys().next().value;
    if (oldest !== undefined) unhealthyZenModels.delete(oldest);
    else break;
  }
}

export function isOpenCodeZenModelUnhealthy(modelId: string, now = Date.now()): boolean {
  const id = modelId.trim();
  if (!id) return false;
  const entry = unhealthyZenModels.get(id);
  if (!entry) return false;
  if (entry.until <= now) {
    unhealthyZenModels.delete(id);
    return false;
  }
  return true;
}

export function getUnhealthyOpenCodeZenModelIds(now = Date.now()): string[] {
  pruneExpired(now);
  return [...unhealthyZenModels.keys()];
}

/**
 * Picks a healthy live OpenCode Zen free-model replacement for `currentModelId`.
 * Avoids `triedModelIds`, `currentModelId`, and models in recent cooldown. If
 * every remaining sibling is temporarily rate-limited, falls back to an untried
 * rate-limited sibling — but NEVER picks a model known to be `model_unavailable`.
 */
export function pickHealthyOpenCodeZenReplacement(args: {
  currentModelId: string;
  listedModelIds?: readonly string[];
  triedModelIds?: Iterable<string>;
  now?: number;
}): string | null {
  const now = args.now ?? Date.now();
  const listed = args.listedModelIds && args.listedModelIds.length > 0
    ? args.listedModelIds
    : getLiveOpenCodeZenFreeModelIds();
  if (listed.length === 0) return null;
  const tried = new Set(Array.from(args.triedModelIds ?? [], (id) => id.trim()).filter(Boolean));
  if (args.currentModelId.trim()) tried.add(args.currentModelId.trim());
  pruneExpired(now);
  const allUnhealthy: string[] = [];
  const unavailableOnly: string[] = [];
  for (const [id, entry] of unhealthyZenModels) {
    allUnhealthy.push(id);
    if (entry.reason === "model_unavailable") unavailableOnly.push(id);
  }
  const healthyPick = pickOpenCodeZenFallbackModelId(listed, {
    exclude: [...tried, ...allUnhealthy],
  });
  if (healthyPick) return healthyPick;
  return pickOpenCodeZenFallbackModelId(listed, { exclude: [...tried, ...unavailableOnly] });
}

export function resetOpenCodeZenHealthForTest(): void {
  unhealthyZenModels.clear();
}
