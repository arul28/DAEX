/**
 * ADE Free Models: models paid for by the sponsored cards shown in the chats
 * that use them. Gravity hosts some; the rest run on DAEX's own key. Anyone
 * can pick one, on any plan and any machine, within one daily allowance
 * (`CloudFreeModelsUsage`); every such chat shows cards. Chat only (a
 * terminal can't show a card), and only in the countries Gravity serves.
 *
 * They run in OpenCode through one OpenAI-compatible provider, `ade-free`,
 * that points at ADE's account server (never at a model's host: the keys stay
 * on the server). The account server maps each alias to its hosts' own model
 * ids, so a model can change there without an app release. A model here that
 * has no host there is offered to nobody until it has one.
 *
 * No import of `modelRegistry` here: the registry reads this table.
 * iOS mirrors it in `WorkFreeModels.swift`; keep the two together.
 */

import type { AttachmentMediaKind } from "./attachmentMedia";
import { BRAND } from "./brand";
import type { ChatErrorPresentation } from "./chatErrorPresentation";
import { DEV_PLACEHOLDER_VERSION } from "./updateTrack";
import { compareUpdateVersions } from "./updateVersions";

/** The OpenCode provider id every ADE Free Model runs under: `opencode/ade-free/<alias>`. */
export const ADE_FREE_OPENCODE_PROVIDER_ID = "ade-free";

/** The Free page source these rows group under. */
export const ADE_FREE_MODELS_SOURCE_ID = "ade-free";

/** Who made a model: the family its logo and name go by (`ProviderLogo`, iOS `providerAssetName`). */
export type AdeFreeModelMaker = "deepseek" | "zai" | "openai" | "meta" | "minimax" | "anthropic" | "particle";

export const ADE_FREE_MODEL_MAKER_LABELS: Record<AdeFreeModelMaker, string> = {
  deepseek: "DeepSeek",
  zai: "Z.ai",
  openai: "OpenAI",
  meta: "Meta",
  minimax: "MiniMax",
  anthropic: "Anthropic",
  particle: "Particle",
};

/** How fast a model uses the day's allowance, cheapest first. Words, never prices: nobody pays for these. */
export type AdeFreeModelCost = "very_low" | "low" | "medium" | "high";

export type AdeFreeModel = {
  /** The model's name for OpenCode and the account server (`opencode/ade-free/<alias>`). */
  alias: string;
  /** The ADE registry id a chat's `modelId` names. */
  id: string;
  displayName: string;
  maker: AdeFreeModelMaker;
  cost: AdeFreeModelCost;
  /** Wears a "New" tag in the picker. Cleared a few weeks after its release. */
  isNew?: true;
  /**
   * Available only on paid DAEX plans (Plus, Pro, Max). Shown to Free accounts
   * as an upgrade perk (`upgradeModelIds`) and enforced by the account server.
   */
  paidOnly?: true;
  /**
   * The alias of the model that took this one's place. The picker leaves this
   * one out wherever the newer one runs; saved chats keep working on it.
   */
  replacedBy?: string;
  /**
   * Gravity publishes no window size, so these are cautious guesses, sent to
   * OpenCode so it compacts in time. The server turns an over-long request
   * into OpenAI's `context_length_exceeded`, which OpenCode compacts on.
   */
  contextWindow: number;
  maxOutputTokens: number;
  capabilities: { tools: boolean; vision: boolean; reasoning: boolean; streaming: boolean };
  /**
   * The model's own `reasoning_effort` levels, lightest first, sent as they
   * are (checked live on Gravity 2026-12-15, and OpenRouter's
   * `supported_efforts` for the models DAEX's key runs; a level a host doesn't
   * know fails there). GLM, Sol and Muse always reason, so they have no `none`.
   */
  reasoningTiers: readonly string[];
  /** The level the model runs at when a call names none, so a chat that never picks one stays as it was. */
  defaultReasoningEffort: string;
  /**
   * The attachments besides images the model reads as file parts (OpenCode's
   * `input`). Gravity takes images and PDFs; audio fails there (a 502,
   * checked live 2026-12-10), so audio and video go as a path the agent can
   * open.
   */
  mediaInput: readonly AttachmentMediaKind[];
  /**
   * The last release without this model: a computer on it or an older one
   * answers "Unknown model". Absent for the two every release with DAEX Free
   * Models knows.
   */
  afterRelease?: string;
};

const adeFreeId = (alias: string): string => `opencode/${ADE_FREE_OPENCODE_PROVIDER_ID}/${alias}`;

/** The last release without the models DAEX's own key runs, and without Muse Ember 1.1. */
const BEFORE_OWN_KEY_MODELS = "1.2.147-beta.1";
/** The last release without the expanded own-key lineup (MiniMax M3.1 Flash, GPT-6 Luna, Claude Haiku 5.5, Particle-1). */
const BEFORE_EXPANDED_FREE_MODELS = "1.2.154-beta.13";

/**
 * Every DAEX Free Model, in the picker's order: the ones that use the day's
 * allowance slowest first (and never draw from the bar while under their
 * hosted cap in US/CA), followed by paid-plan free models. What a new chat
 * starts on is `ADE_FREE_DEFAULT_MODEL_IDS`, never this order.
 * `deepseek-v4.1-flash` (the 1017 release) keeps its first alias: saved chats
 * name it, and all three hosted models remain selectable.
 */
export const ADE_FREE_MODELS: readonly AdeFreeModel[] = [
  {
    alias: "glm-5.3-flash",
    id: adeFreeId("glm-5.3-flash"),
    displayName: "GLM 5.3 Flash",
    maker: "zai",
    cost: "very_low",
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "high", "max"],
    defaultReasoningEffort: "max",
    mediaInput: ["pdf"],
  },
  {
    alias: "deepseek-v4.1-flash-1214",
    id: adeFreeId("deepseek-v4.1-flash-1214"),
    displayName: "DeepSeek V4.1 Flash 1214",
    maker: "deepseek",
    cost: "very_low",
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["none", "low", "high", "max"],
    defaultReasoningEffort: "high",
    mediaInput: ["pdf"],
    afterRelease: "1.2.146-beta.1",
  },
  {
    alias: "deepseek-v4.1-flash",
    id: adeFreeId("deepseek-v4.1-flash"),
    displayName: "DeepSeek V4.1 Flash 1017",
    maker: "deepseek",
    cost: "very_low",
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["none", "low", "high", "max"],
    defaultReasoningEffort: "high",
    mediaInput: ["pdf"],
  },
  {
    alias: "muse-ember-1.1",
    id: adeFreeId("muse-ember-1.1"),
    displayName: "Muse Ember 1.1",
    maker: "meta",
    cost: "very_low",
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "high",
    mediaInput: [],
    afterRelease: BEFORE_OWN_KEY_MODELS,
  },
  {
    alias: "minimax-m3.1-flash",
    id: adeFreeId("minimax-m3.1-flash"),
    displayName: "MiniMax M3.1 Flash",
    maker: "minimax",
    cost: "very_low",
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    mediaInput: [],
    afterRelease: BEFORE_EXPANDED_FREE_MODELS,
  },
  {
    alias: "gpt-6-luna",
    id: adeFreeId("gpt-6-luna"),
    displayName: "GPT-6 Luna",
    maker: "openai",
    cost: "very_low",
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    mediaInput: [],
    afterRelease: BEFORE_EXPANDED_FREE_MODELS,
  },
  {
    alias: "claude-haiku-5-5",
    id: adeFreeId("claude-haiku-5-5"),
    displayName: "Claude Haiku 5.5",
    maker: "anthropic",
    cost: "very_low",
    isNew: true,
    // Capped at 80K (20K headroom under 100K) because upstream rates jump 5x
    // past 100K input tokens; the account server also enforces this ceiling with
    // `context_length_exceeded`.
    contextWindow: 80_000,
    maxOutputTokens: 16_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "medium",
    mediaInput: [],
    afterRelease: BEFORE_EXPANDED_FREE_MODELS,
  },
  {
    alias: "particle-1",
    id: adeFreeId("particle-1"),
    displayName: "Particle-1",
    maker: "particle",
    cost: "low",
    paidOnly: true,
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "medium", "high"],
    defaultReasoningEffort: "high",
    mediaInput: [],
    afterRelease: BEFORE_EXPANDED_FREE_MODELS,
  },
  {
    alias: "gpt-6.1-terra",
    id: adeFreeId("gpt-6.1-terra"),
    displayName: "GPT-6.1 Terra",
    maker: "openai",
    cost: "medium",
    paidOnly: true,
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["none", "low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    mediaInput: [],
    afterRelease: BEFORE_OWN_KEY_MODELS,
  },
  {
    alias: "gpt-6.2-sol",
    id: adeFreeId("gpt-6.2-sol"),
    displayName: "GPT-6.2 Sol",
    maker: "openai",
    cost: "high",
    paidOnly: true,
    isNew: true,
    contextWindow: 128_000,
    maxOutputTokens: 32_000,
    capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
    reasoningTiers: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "low",
    mediaInput: [],
    afterRelease: BEFORE_OWN_KEY_MODELS,
  },
];

/**
 * What a new chat nobody picked a model for starts on: the first of these
 * that its computer runs and the account is offered.
 */
export const ADE_FREE_DEFAULT_MODEL_IDS: readonly string[] = ["deepseek-v4.1-flash-1214", "glm-5.3-flash", "deepseek-v4.1-flash"].map(adeFreeId);

const BY_ALIAS = new Map(ADE_FREE_MODELS.map((model) => [model.alias, model]));
const BY_ID = new Map(ADE_FREE_MODELS.map((model) => [model.id, model]));

export function adeFreeModelByAlias(alias: string | null | undefined): AdeFreeModel | null {
  return (alias && BY_ALIAS.get(alias.trim())) || null;
}

/**
 * The ADE Free Model a model id names: the registry id
 * (`opencode/ade-free/<alias>`) or OpenCode's own (`ade-free/<alias>`).
 */
export function adeFreeModelById(modelId: string | null | undefined): AdeFreeModel | null {
  const id = modelId?.trim();
  if (!id) return null;
  const direct = BY_ID.get(id);
  if (direct) return direct;
  const prefix = `${ADE_FREE_OPENCODE_PROVIDER_ID}/`;
  return id.startsWith(prefix) ? adeFreeModelByAlias(id.slice(prefix.length)) : null;
}

export const ADE_FREE_MODELS_CHAT_ONLY_MESSAGE = `${BRAND.NAME} Free Models are chat-only.`;

export function assertCliModelAllowed(...models: (string | null | undefined)[]): void {
  if (models.some(isAdeFreeModelId)) throw new Error(ADE_FREE_MODELS_CHAT_ONLY_MESSAGE);
}

export function isAdeFreeModelId(modelId: string | null | undefined): boolean {
  return adeFreeModelById(modelId) !== null;
}

/**
 * Whether a computer on this DAEX version runs the model, so a picker offers
 * only what the chat's computer can start. An unknown version and a dev build
 * read as yes.
 */
export function computerRunsAdeFreeModel(modelId: string, version: string | null | undefined): boolean {
  const after = adeFreeModelById(modelId)?.afterRelease;
  const release = version?.trim();
  if (!after || !release || release === DEV_PLACEHOLDER_VERSION || release.startsWith("0.0.0")) return true;
  return compareUpdateVersions(release, after) > 0;
}

/**
 * The model ids a picker lists, in its order: those of `offeredIds` (the
 * account's) that the chat's computer runs, without one whose replacement is
 * listed too. `currentId`, the chat's own model, always stays.
 */
export function listedAdeFreeModelIds(offeredIds: readonly string[], version: string | null | undefined, currentId?: string | null): string[] {
  const offered = new Set(offeredIds);
  const runs = ADE_FREE_MODELS.filter((model) => offered.has(model.id) && computerRunsAdeFreeModel(model.id, version));
  const aliases = new Set(runs.map((model) => model.alias));
  const current = adeFreeModelById(currentId)?.alias;
  return runs.filter((model) => model.alias === current || !model.replacedBy || !aliases.has(model.replacedBy)).map((model) => model.id);
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * The day's allowance as it is at `now`: an answer read before its reset
 * reads as full again, until the next midnight UTC.
 */
export function adeFreeUsageNow(usage: { leftPercent: number; resetsAt: number }, now: number): { leftPercent: number; resetsAt: number } {
  if (now < usage.resetsAt) return { leftPercent: Math.max(0, Math.min(100, usage.leftPercent)), resetsAt: usage.resetsAt };
  return { leftPercent: 100, resetsAt: adeFreeNextReset(now) };
}

/** When the day `at` falls in ends for these models: the next midnight UTC. */
export function adeFreeNextReset(at: number): number {
  return (Math.floor(at / DAY_MS) + 1) * DAY_MS;
}

/** A reset in the person's own time: "7:00 PM". */
export function adeFreeResetTime(resetsAt: number): string {
  return new Date(resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** What an app or a computer sends as `CLOUD_KNOWN_FREE_MODELS_QUERY`: every alias in its own table. */
export const KNOWN_ADE_FREE_MODEL_ALIASES = ADE_FREE_MODELS.map((model) => model.alias).join(",");

/**
 * Whether the sender of that list can run the model. A release from before
 * the list sends none, and knows only the models with no `afterRelease`.
 */
export function callerKnowsAdeFreeModel(model: AdeFreeModel, knownAliases: string | null): boolean {
  return !model.afterRelease || (knownAliases ?? "").split(",").includes(model.alias);
}

/**
 * Whether a chat reports to a parent chat: stored `spawnKind: "subagent"`
 * with a parent. Such a chat never runs an ADE Free Model, and no client
 * reports it as watched or shows it a sponsored card. A chat of its own (no
 * parent, or a parent it does not report to, `peer`) runs them with cards.
 */
export function chatReportsToParent(session: {
  orchestrationParentSessionId?: string | null;
  spawnKind?: string | null;
} | null | undefined): boolean {
  return session?.spawnKind === "subagent" && Boolean(session.orchestrationParentSessionId?.trim());
}

const OWN_CHAT_RULE = `A ${BRAND.NAME} Free Model runs only in a chat of its own, not in a chat that reports to another chat.`;
/** A turn of a chat that reports to a parent, or a model switch to one there. */
export const ADE_FREE_MODELS_REPORTING_CHAT_MESSAGE = `${OWN_CHAT_RULE} Take this chat over (Stop reports), or start a new chat.`;
/** A parent's message to its chat on one that does not report: told to the parent's agent. */
export const ADE_FREE_MODELS_PARENT_MESSAGE_REFUSED =
  `A ${BRAND.NAME} Free Model runs only in a chat of its own, so this chat takes no messages from its parent chat. Use another model for a chat that works for you.`;
/** A new chat on one with a parent that it reports to, or that an agent starts under itself (`daex chat create`). */
export const ADE_FREE_MODELS_REPORTING_CREATE_MESSAGE =
  `A ${BRAND.NAME} Free Model runs only in a chat of its own. Start this chat with no parent chat (--no-parent in the CLI), or pick another model.`;
/** Making a chat on one report to a parent (Report back, `daex chat promote`, `daex chat set-parent`). */
export const ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE = `${OWN_CHAT_RULE} Pick another model for this chat first.`;
/** The short reason beside a greyed "Report back" on a chat that runs one. */
export const ADE_FREE_MODELS_REPORTING_CHANGE_SHORT = "Not with a free model";
/** The model picker's line on a Free Models row in a chat that reports to its parent. */
export const ADE_FREE_MODELS_REPORTING_ROW_LINE = "Only in a chat of its own";

/**
 * The account server's `free_models_consent` refusal when the iPhone watching
 * the chat has tracking off: Gravity takes no call without the hashed email,
 * and the iPhone sends it only with tracking allowed. The chat's error card
 * finds this sentence (`adeFreeModelsConsentPresentation`).
 */
export const ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL =
  `${BRAND.NAME} Free Models need tracking allowed for ${BRAND.NAME} on the iPhone watching this chat (iOS Settings > Privacy > Tracking).`;

/**
 * The card for a `free_models_consent` refusal, which comes back on every
 * retry until the person changes a setting: the server's own sentence, and
 * that setting where the card would say "Retry". The iPhone shows it as sent;
 * desktop and web show the server's sentence as the line. "On this iPhone",
 * not "in iOS Settings": until Apple has asked, Settings has no tracking
 * switch for the app, and the chat's notice offers Allow instead.
 */
export function adeFreeModelsConsentPresentation(serverMessage: string): ChatErrorPresentation {
  return serverMessage.includes(ADE_FREE_MODELS_IPHONE_TRACKING_REFUSAL)
    ? {
        title: `${BRAND.NAME} Free Models need tracking allowed`,
        body: serverMessage,
        nextAction: `Allow tracking for ${BRAND.NAME} on this iPhone, or switch model.`,
      }
    : {
        // Ads off, not agreed yet, or agreed while the account's email couldn't be read: either way the switch.
        title: `${BRAND.NAME} Free Models can't run yet`,
        body: serverMessage,
        nextAction: `Turn ads on for ${BRAND.NAME} Free Models (or off and on again), or switch model.`,
      };
}

/** The refusals that hold one model back while others run: the way on is another model, GitHub, or Plus. */
export const ADE_FREE_MODELS_NO_ADS_CODE = "free_models_no_ads";
export const ADE_FREE_MODELS_CONNECT_GITHUB_CODE = "free_models_connect_github";
export const ADE_FREE_MODELS_PLAN_REQUIRED_CODE = "free_models_plan_required";
/** `free_models_no_ads`: ten ad requests in a row found none to serve, and only ads pay for this model. */
export const ADE_FREE_MODELS_NO_ADS_REFUSAL =
  "We're unable to serve ads on this connection right now, so this model isn't available here. Switch to another free model or sign in with a provider you already have.";
/** `free_models_connect_github`: an unverified account used its smaller daily limit of the models on DAEX's own key. */
export const ADE_FREE_MODELS_CONNECT_GITHUB_REFUSAL =
  "You've used the smaller daily limit for this model. It resets at midnight UTC. Connect a GitHub account at least 30 days old in Settings to raise it, or switch to another free model or a provider you already have an account for.";
/** `free_models_plan_required`: a Free account tried to run a paid-plan DAEX Free Model. */
export const ADE_FREE_MODELS_PLAN_REQUIRED_REFUSAL =
  `This free model is included with ${BRAND.NAME} Plus, Pro, and Max plans. Upgrade to unlock it along with 2× the daily allowance, or switch to another ${BRAND.NAME} Free Model.`;

const FREE_MODELS_NO_ADS_SENTENCE = /(?:can't|unable to) serve ads on this connection|ads aren't loading on this connection/i;
const FREE_MODELS_NO_ADS_ALL_SENTENCE = /so (?:ADE|DAEX) Free Models are paused/i;
const FREE_MODELS_NETWORK_LIMIT_SENTENCE = /network has reached its limit for unverified (?:(?:ADE|DAEX) Free Models )?accounts|unverified accounts are using this network/i;
const FREE_MODELS_CONNECT_GITHUB_SENTENCE = /network has reached its limit for unverified (?:(?:ADE|DAEX) Free Models )?accounts|unverified accounts are using this network|used the smaller daily limit for (?:this model|these models)/i;

/**
 * The card the host sends for a refusal of one model, for the clients that
 * draw a title and the server's sentence under it (desktop, web and the
 * iPhone, older ones too). Null for the others.
 */
export function adeFreeModelsHeldPresentation(refusal: AdeFreeModelsServerRefusal): ChatErrorPresentation | null {
  if (refusal.code === ADE_FREE_MODELS_NO_ADS_CODE) {
    return {
      title: FREE_MODELS_NO_ADS_ALL_SENTENCE.test(refusal.message) ? `${BRAND.NAME} Free Models are paused` : "This model needs ads",
      body: refusal.message,
    };
  }
  if (refusal.code === ADE_FREE_MODELS_CONNECT_GITHUB_CODE) {
    return {
      title: FREE_MODELS_NETWORK_LIMIT_SENTENCE.test(refusal.message) ? "This network's free limit is reached" : "Free model limit reached",
      body: refusal.message,
    };
  }
  if (refusal.code === ADE_FREE_MODELS_PLAN_REQUIRED_CODE) return { title: `Included with ${BRAND.NAME} Plus`, body: refusal.message };
  return null;
}

/** A refusal from the account server for an ADE Free Model: its `CloudFreeModelsErrorCode` and its own sentence. */
export type AdeFreeModelsServerRefusal = { code: string; message: string };

/** A `CloudFreeModelsErrorCode` in a text: the account server's refusal of an ADE Free Model. */
export const ADE_FREE_MODELS_REFUSAL_CODE = /\bfree_models_[a-z_]+\b/;

/** Every message and raw response body on an error and the errors it wraps (`cause`, `error`, `data`, `response`). */
function errorTexts(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const record = value as Record<string, unknown>;
  const response = record.response && typeof record.response === "object" ? record.response as Record<string, unknown> : null;
  const responseBodyTexts = typeof response?.body === "string"
    ? (response.body.trim() ? [response.body.trim()] : [])
    : response?.body && typeof response.body === "object"
      ? errorTexts(response.body, seen)
      : [];
  return [
    ...[record.code, record.message, record.responseBody].flatMap((text) => (typeof text === "string" && text.trim() ? [text.trim()] : [])),
    ...responseBodyTexts,
    ...errorTexts(record.data, seen),
    ...errorTexts(record.cause, seen),
    ...errorTexts(record.error, seen),
  ];
}

/**
 * The account server's refusal of an ADE Free Model in a failed model call,
 * or null. The server answers an OpenAI-shaped error
 * (`{ error: { code, message } }`, a 403 or 429); OpenCode passes on its
 * sentence as the error's message and the raw answer as `response.body`.
 * Read so the chat shows the server's sentence and keeps its code, instead
 * of the sign-in failure a 403 otherwise reads as.
 */
export function adeFreeModelsRefusalOfError(error: unknown): AdeFreeModelsServerRefusal | null {
  let code: string | null = null;
  let message: string | null = null;
  // The error's own message, for a body that is cut off or missing.
  let plain: string | null = null;
  for (const text of errorTexts(error)) {
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null;
        const body = parsed && typeof parsed === "object" ? parsed.error : null;
        if (typeof body?.code === "string" && ADE_FREE_MODELS_REFUSAL_CODE.test(body.code)) {
          code ??= body.code;
          if (typeof body.message === "string" && body.message.trim()) message ??= body.message.trim();
        }
      } catch {
        // A cut-off body: its code, if any, is read below.
      }
    }
    const found = ADE_FREE_MODELS_REFUSAL_CODE.exec(text)?.[0];
    if (found) code ??= found;
    else if (!text.startsWith("{")) plain ??= text;
  }
  const sentence = message ?? plain;
  if (!code && sentence) {
    if (FREE_MODELS_NO_ADS_SENTENCE.test(sentence)) code = ADE_FREE_MODELS_NO_ADS_CODE;
    else if (FREE_MODELS_CONNECT_GITHUB_SENTENCE.test(sentence)) code = ADE_FREE_MODELS_CONNECT_GITHUB_CODE;
  }
  return code && sentence ? { code, message: sentence } : null;
}

/**
 * The retry row for a model call the account server asked to wait (a 429
 * with `retry-after`: the minute's limits, or a slowed account): its own
 * sentence and the wait, "DAEX Free Models are busy. Next try in 37 s.".
 * Null for any other retry, which keeps the provider's row.
 */
export function adeFreeModelsRetryDetail(error: unknown, retryDelayMs: number | null | undefined): string | null {
  const refusal = adeFreeModelsRefusalOfError(error);
  if (!refusal) return null;
  const sentence = /[.!?]$/.test(refusal.message) ? refusal.message : `${refusal.message}.`;
  const delay = typeof retryDelayMs === "number" && Number.isFinite(retryDelayMs) && retryDelayMs > 0 ? retryDelayMs : null;
  return delay == null ? sentence : `${sentence} Next try in ${Math.max(1, Math.round(delay / 1_000))} s.`;
}
