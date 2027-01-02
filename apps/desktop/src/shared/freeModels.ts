/**
 * Free models: models a person can chat with without any paid plan, account
 * or key. The model picker's Free page lists them, a computer with nothing
 * signed in starts new chats on one, and a new person's sign-in strip offers
 * them.
 *
 * Two sources: OpenCode Zen's free tier (no account, no key, served only to
 * OpenCode, `modelOnlyRunsInOpenCode`), and ADE Free Models (`adeFreeModels.ts`:
 * Gravity's models, paid for by the sponsored cards in their chats, so they
 * carry the `ad-supported` badge).
 *
 * iOS mirrors these rules in `WorkFreeModels.swift`; keep the two together.
 */
import { BRAND } from "./brand";
import { ADE_FREE_DEFAULT_MODEL_IDS, ADE_FREE_MODELS_SOURCE_ID, ADE_FREE_OPENCODE_PROVIDER_ID, adeFreeModelByAlias, adeFreeUsageNow } from "./adeFreeModels";
import { modelOnlyRunsInOpenCode } from "./harnessRoutes";
import { getFreeModelDefaultIds } from "./modelRegistry";
import { PLAN_PROVIDERS, providerPlanMainId, savedPlanRuns } from "./providerPlans";
import type { CloudFreeModelsUsage } from "./adeCloud";
import type { CloudSignInStatus } from "./cloudSignIns";
import type { ProviderLoginStatus } from "./types/providerLogins";
import type { CloudAccountSignInsWithCarried } from "../../../account-directory/src/cloud/contract";

/** The tag a Free page row shows. */
export type FreeModelBadge = "free" | "ad-supported";

export const FREE_MODEL_BADGE_LABELS: Record<FreeModelBadge, string> = {
  free: "Free",
  "ad-supported": "Ad-supported",
};

/** Where a free model comes from. Each source is one group (tab) on the Free page. */
export type FreeModelSourceId = "opencode-zen" | typeof ADE_FREE_MODELS_SOURCE_ID | (string & {});

export const FREE_MODEL_SOURCE_LABELS: Record<string, string> = {
  "opencode-zen": "OpenCode Zen",
  [ADE_FREE_MODELS_SOURCE_ID]: `${BRAND.NAME} Free Models`,
};

export function freeModelSourceLabel(source: FreeModelSourceId): string {
  return FREE_MODEL_SOURCE_LABELS[source] ?? source;
}

/** One model's place on the Free page. */
export type FreeModelEntry = {
  source: FreeModelSourceId;
  badge: FreeModelBadge;
};

/** The descriptor fields the rule reads, so callers need not pass a full descriptor. */
export type FreeModelCandidate = {
  id: string;
  openCodeProviderId?: string | null;
  openCodeModelId?: string | null;
};

const OPENCODE_REGISTRY_PREFIX = "opencode/";

/**
 * The OpenCode provider and model of a registry id (`opencode/<provider>/<model>`),
 * for a caller that has only the id.
 */
function openCodeParts(model: FreeModelCandidate): { provider: string; model: string } | null {
  if (model.openCodeProviderId && model.openCodeModelId) {
    return { provider: model.openCodeProviderId, model: model.openCodeModelId };
  }
  if (!model.id.startsWith(OPENCODE_REGISTRY_PREFIX)) return null;
  const rest = model.id.slice(OPENCODE_REGISTRY_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { provider: rest.slice(0, slash), model: rest.slice(slash + 1) };
}

/** The Free page row for a model, or null when the model is not free. */
export function freeModelEntry(model: FreeModelCandidate): FreeModelEntry | null {
  const parts = openCodeParts(model);
  if (parts?.provider === ADE_FREE_OPENCODE_PROVIDER_ID) {
    return adeFreeModelByAlias(parts.model) ? { source: ADE_FREE_MODELS_SOURCE_ID, badge: "ad-supported" } : null;
  }
  if (parts && modelOnlyRunsInOpenCode(parts.provider, parts.model)) {
    return { source: "opencode-zen", badge: "free" };
  }
  return null;
}

export function isFreeModel(model: FreeModelCandidate): boolean {
  return freeModelEntry(model) !== null;
}

/**
 * The same rule for a bare model id: a registry id (`opencode/opencode/big-pickle`)
 * or OpenCode's own `<provider>/<model>` (`opencode/big-pickle`), as a runtime
 * reports a settled turn's model.
 */
export function isFreeModelId(modelId: string | null | undefined): boolean {
  const id = modelId?.trim();
  if (!id) return false;
  if (isFreeModel({ id })) return true;
  // OpenCode's own id has one slash; a registry id the rule above declined
  // is not read again as one.
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1 || id.includes("/", slash + 1)) return false;
  return isFreeModel({ id, openCodeProviderId: id.slice(0, slash), openCodeModelId: id.slice(slash + 1) });
}

/** A free model that shows sponsored cards in its chats: never picked for a person who didn't choose it. */
export function isAdSupportedFreeModelId(modelId: string | null | undefined): boolean {
  const id = modelId?.trim();
  return Boolean(id) && freeModelEntry({ id: id! })?.badge === "ad-supported";
}

/** A free model from OpenCode Zen's free tier (no account, no key, no sponsored cards). */
export function isOpenCodeZenFreeModel(model: FreeModelCandidate): boolean {
  return freeModelEntry(model)?.source === "opencode-zen";
}

/** Registry id or OpenCode `<provider>/<model>` id belonging to OpenCode Zen's free tier. */
export function isOpenCodeZenFreeModelId(modelId: string | null | undefined): boolean {
  const id = modelId?.trim();
  if (!id) return false;
  if (isOpenCodeZenFreeModel({ id })) return true;
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1 || id.includes("/", slash + 1)) return false;
  return isOpenCodeZenFreeModel({ id, openCodeProviderId: id.slice(0, slash), openCodeModelId: id.slice(slash + 1) });
}

/**
 * Pick a healthy live OpenCode Zen free model from `listedModelIds`, skipping
 * any excluded ids (such as models that just failed with `model_unavailable` or
 * `rate_limit`), honoring `preferred` first and falling back to active `*-free`
 * catalog models ahead of hardcoded legacy aliases.
 */
export function pickOpenCodeZenFallbackModelId(
  listedModelIds: readonly string[],
  options?: {
    exclude?: Iterable<string>;
    preferred?: readonly string[];
  },
): string | null {
  const excluded = new Set(Array.from(options?.exclude ?? [], (id) => id.trim()).filter(Boolean));
  const candidates = listedModelIds.filter((id) => isOpenCodeZenFreeModelId(id) && !excluded.has(id.trim()));
  if (candidates.length === 0) return null;
  const preferred = options?.preferred ?? getFreeModelDefaultIds();
  for (const id of preferred) {
    if (candidates.includes(id)) return id;
  }
  const suffixFree = candidates.find((id) => id.endsWith("-free"));
  return suffixFree ?? candidates[0] ?? null;
}

/**
 * The free model a new chat starts on when nothing is signed in: the first of
 * `preferred` (the model manifest's `defaults.free`) that is listed now, else
 * the first listed free model (preferring live `*-free` models). Zen's free
 * models come and go, so a preferred id that left the list never strands a new
 * person on a model that is gone. Ad-supported models are never picked here:
 * their chats show cards, which the person agrees to when they pick one themselves.
 */
export function pickFreeDefaultModelId(
  freeModelIds: readonly string[],
  preferred: readonly string[],
): string | null {
  const candidates = freeModelIds.filter((id) => !isAdSupportedFreeModelId(id));
  for (const id of preferred) {
    if (candidates.includes(id)) return id;
  }
  const suffixFree = candidates.find((id) => id.endsWith("-free"));
  return suffixFree ?? candidates[0] ?? null;
}

/**
 * What the account has to run a chat with on DAEX Cloud, from one of two
 * sources (`cloudSignInFactsOfAccount`, `cloudSignInFactsOfSignIns`), never
 * from a computer, which may not exist yet or may be asleep.
 * - `signInsEnabled`: DAEX Cloud's sign-ins are not all switched off.
 * - `savedKey`: a DAEX Cloud key, or a Claude or ChatGPT subscription for
 *   every Cloud computer (`providerPlans.ts`), is saved.
 * - `signInOn`: a sign-in carried from a computer reaches DAEX Cloud (its
 *   own DAEX Cloud switch on).
 */
export type CloudSignInFacts = {
  signInsEnabled: boolean;
  savedKey: boolean;
  signInOn: boolean;
};

/**
 * Whether the account has nothing a DAEX Cloud computer could run a chat
 * with: no sign-in that reaches DAEX Cloud, no saved DAEX Cloud key.
 * Null when it isn't known (no facts, or DAEX Cloud sign-ins switched off: the person signs in on each computer, a choice and not a
 * missing sign-in). Only `true` starts a new DAEX Cloud chat on a free model.
 *
 * iOS mirrors it in `workCloudNothingSignedIn` (`WorkFreeModels.swift`).
 */
export function cloudNothingSignedIn(facts: CloudSignInFacts | null): boolean | null {
  if (!facts || !facts.signInsEnabled) return null;
  return !facts.savedKey && !facts.signInOn;
}

/** The facts from the desktop's account reads: its sign-ins with their DAEX Cloud switches, and the saved keys. Null when one is missing. */
export function cloudSignInFactsOfAccount(
  status: Pick<ProviderLoginStatus, "cloud" | "signIns"> | null,
  saved: CloudSignInStatus["saved"] | null,
  plans?: CloudSignInStatus["plans"],
): CloudSignInFacts | null {
  if (!status || !saved) return null;
  return {
    signInsEnabled: status.cloud.enabled,
    savedKey: saved.some((entry) => entry.saved)
      || plans?.some((plan) => plan.enabled && plan.accounts.some((account) => !account.needsSignIn)) === true,
    signInOn: status.signIns.some((signIn) => signIn.onForCloud),
  };
}

/**
 * The facts from `GET /cloud/sign-ins` (ADE Web; iOS reads the same route).
 * Null when not known (the vault didn't answer, or a server that leaves
 * `carried` out). A server that leaves `carriedOn` out reads every carried
 * sign-in as on: the safe side.
 */
export function cloudSignInFactsOfSignIns(answer: CloudAccountSignInsWithCarried | null | undefined): CloudSignInFacts | null {
  if (!answer || answer.unknown || !answer.carried) return null;
  const on = answer.carriedOn;
  return {
    signInsEnabled: on ? on.enabled : true,
    savedKey: answer.signIns.some((entry) => PLAN_PROVIDERS.some((provider) => providerPlanMainId(provider) === entry.id) ? savedPlanRuns(entry) : entry.saved),
    signInOn: Object.values(on ? on.providers : answer.carried).some((value) => value === true),
  };
}

/** The fields of the account state's `freeModels` (`CloudFreeModelsState`) the rule reads. */
export type CloudFreeModelsFacts = {
  available: boolean;
  consent?: string | null;
  locked?: unknown;
  throttle?: string | null;
  /** What is left of the account's day; left out by an older server. */
  usage?: CloudFreeModelsUsage;
  /** Models that do not draw from the daily bar right now and remain usable at 0%. */
  noBarModelIds?: readonly string[];
};

/** Whether a specific DAEX Free Model does NOT draw from the daily bar right now. */
export function daexFreeModelSkipsBar(
  modelId: string | null | undefined,
  free: Pick<CloudFreeModelsFacts, "noBarModelIds"> | null | undefined,
): boolean {
  const id = modelId?.trim();
  if (!id || !free?.noBarModelIds?.length) return false;
  return free.noBarModelIds.includes(id);
}

/**
 * Whether DAEX Free Models take a chat for this person now: available where they
 * are, not locked, not paused, and either room left in the day OR at least one
 * no-bar model still available at 0% (unknown usage reads as room). Their answer
 * about the ads is not part of it: a new chat may start before one, a switch in
 * a chat may not.
 */
export function daexFreeModelsRunNow(free: CloudFreeModelsFacts, now = Date.now()): boolean {
  if (!free.available || free.locked || free.throttle === "paused") return false;
  if (!free.usage) return true;
  if (adeFreeUsageNow(free.usage, now).leftPercent > 0) return true;
  return (free.noBarModelIds?.length ?? 0) > 0;
}

/**
 * The free model a new DAEX Cloud chat starts on when the account has
 * nothing to run one with there (`cloudNothingSignedIn`), or null.
 * `listedModelIds`: the models DAEX Cloud lists for this account
 * (`GET /cloud/models`), so the picker shows what the chat runs.
 *
 * The first of `ADE_FREE_DEFAULT_MODEL_IDS` listed when the account state has `freeModels` and
 * they run for this person now (available, not locked, not paused, room left in the day or
 * no-bar models available at 0%) and the person has not said no to their ads (a yes, or no answer
 * yet: where they don't start on, the first message of such a chat asks for it at Send); otherwise,
 * and after a no, OpenCode Zen's free model (`zenFreeDefaultModelId`).
 *
 * iOS mirrors it in `workCloudFreeDefaultModelId` (`WorkFreeModels.swift`).
 */
export function cloudChatFreeDefaultModelId(input: {
  freeModels: CloudFreeModelsFacts | null | undefined;
  listedModelIds: readonly string[];
  now?: number;
}): string | null {
  const listed = new Set(input.listedModelIds);
  const free = input.freeModels;
  const now = input.now ?? Date.now();
  if (free && daexFreeModelsRunNow(free, now) && free.consent !== "declined") {
    const barZero = Boolean(free.usage && adeFreeUsageNow(free.usage, now).leftPercent === 0);
    const noBar = barZero ? new Set(free.noBarModelIds ?? []) : null;
    const daex = ADE_FREE_DEFAULT_MODEL_IDS.find((id) => listed.has(id) && (!noBar || noBar.has(id)));
    if (daex) return daex;
  }
  return zenFreeDefaultModelId(input.listedModelIds);
}

/**
 * OpenCode Zen's free model of `listedModelIds` a new chat starts on, by the
 * same preference as a computer with nothing signed in: the model manifest's
 * `defaults.free`, else Big Pickle (`getFreeModelDefaultIds`), else the first
 * listed. Null when none is listed.
 */
export function zenFreeDefaultModelId(listedModelIds: readonly string[]): string | null {
  return pickFreeDefaultModelId(listedModelIds.filter((id) => isFreeModelId(id)), getFreeModelDefaultIds());
}

export const OPENCODE_ZEN_FREE_RATE_LIMITED_DETAIL = "opencode_zen_free_rate_limited";
export const OPENCODE_ZEN_FREE_ALLOWANCE_DETAIL = "opencode_zen_free_allowance";
export const OPENCODE_ZEN_FREE_UNAVAILABLE_DETAIL = "opencode_zen_free_unavailable";

export { FREE_MODEL_FALLBACK_DEFAULT_ID, getFreeModelDefaultIds } from "./modelRegistry";
