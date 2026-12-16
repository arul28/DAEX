import { CLAUDE_PROMPT_CACHE_TTL_MS, claudePromptCacheSinceMs, type ClaudePromptCache } from "./claudePromptCache";
import { CTO_CONTEXT_REFRESHED_STATUS, type AgentChatEvent, type AgentChatEventEnvelope } from "./types/chat";

// ---------------------------------------------------------------------------
// Providers with an idle compaction policy. Support for a manual
// /compact command alone does not establish a cache lifetime.
// ---------------------------------------------------------------------------
const COMPACT_FIRST_PROVIDERS = new Set(["claude", "codex", "pi", "opencode", "cursor"]);

export function compactFirstSupportedProvider(provider: string | null | undefined): boolean {
  return typeof provider === "string" && COMPACT_FIRST_PROVIDERS.has(provider);
}

// ---------------------------------------------------------------------------
// Estimated cache lifetime for the idle policy. Even for the same thread,
// elapsed time alone cannot confirm a cache hit or miss. Use the longest
// configured window when the model vendor is unknown.
//
// Claude's is measured per chat (the turn's own cache writes say 5 minutes or
// 1 hour; see `shared/claudePromptCache.ts`). The others are their vendor's
// documented window:
//
//   OpenAI — "Use `prompt_cache_options.ttl` to control the minimum cache
//   lifetime. The only supported value, `30m`, is also the default."
//   https://developers.openai.com/api/docs/guides/prompt-caching
//   (Models before GPT-5.6: `in_memory` is 5-10 minutes, up to an hour.)
//
//   Anthropic — 5 minutes, or 1 hour at 2x the input price.
//   https://platform.claude.com/docs/en/build-with-claude/prompt-caching
//
// Pi, OpenCode and Cursor run whatever model the person picked, so their cache
// window belongs to that model's vendor, not to the harness. OpenCode reports
// the vendor (`providerID`); Pi ids carry it as a `provider/model` prefix;
// Cursor ids name the model, and its own models count as unknown.
// ---------------------------------------------------------------------------
const OPENAI_PROMPT_CACHE_IDLE_MS = 30 * 60 * 1000;
const ANTHROPIC_PROMPT_CACHE_IDLE_MS = 60 * 60 * 1000;
/** No known window: assume the longest, so the offer is never early. */
const UNKNOWN_PROMPT_CACHE_IDLE_MS = ANTHROPIC_PROMPT_CACHE_IDLE_MS;

/** The vendor behind a Pi or OpenCode model id, from its `provider/model` prefix. */
export function compactFirstCacheVendor(model: string | null | undefined): "anthropic" | "openai" | null {
  const id = (model ?? "").toLowerCase();
  if (!id) return null;
  if (/(^|[/:_-])(anthropic|claude)([/:_-]|$)/.test(id)) return "anthropic";
  if (/(^|[/:_-])(openai|codex)([/:_-]|$)/.test(id) || /(^|[/:_-])gpt-/.test(id)) return "openai";
  return null;
}

/** Idle time before a large chat becomes eligible for the offer. */
export function compactFirstIdleMs(args: {
  provider: string;
  model?: string | null;
  cache?: ClaudePromptCache | null;
  /** An explicit window, from the brain's summary (`AgentChatSessionSummary.compactFirstIdleMs`). */
  idleMs?: number | null;
}): number {
  if (args.idleMs != null && Number.isFinite(args.idleMs) && args.idleMs > 0) return args.idleMs;
  if (args.provider === "claude") return CLAUDE_PROMPT_CACHE_TTL_MS[args.cache?.ttl ?? "1h"];
  // Codex runs OpenAI models through the Responses API, whatever a custom
  // `model_provider` names (config-reference: `model_providers`, `wire_api`).
  if (args.provider === "codex") return OPENAI_PROMPT_CACHE_IDLE_MS;
  return compactFirstCacheVendor(args.model) === "openai" ? OPENAI_PROMPT_CACHE_IDLE_MS : UNKNOWN_PROMPT_CACHE_IDLE_MS;
}
/**
 * `ADE_COMPACT_FIRST_IDLE_MS` shortens every provider's window for a brain, so
 * the offer can be tried without waiting out a real cache. The brain uses it
 * and sends the result on the session summary; nothing else reads the
 * environment.
 */
export function compactFirstIdleMsFromEnv(env: Record<string, string | undefined>): number | null {
  const parsed = Number(env.ADE_COMPACT_FIRST_IDLE_MS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
/**
 * When the chat reaches its idle threshold, given when its last turn ended (and
 * started, so a `since` from an earlier turn is not trusted); null with no
 * finished turn. Claude times the entry from the request that wrote or read it
 * (`since`); every other provider counts from the end of the turn, because no
 * cache write is reported to us.
 */
export function compactFirstEligibleAtMs(
  args: { provider: string; model?: string | null; cache?: ClaudePromptCache | null; idleMs?: number | null },
  turnEndedAtMs: number | null,
  turnStartedAtMs?: number | null,
): number | null {
  if (turnEndedAtMs == null || !Number.isFinite(turnEndedAtMs)) return null;
  const idleMs = compactFirstIdleMs(args);
  if (args.provider !== "claude") return turnEndedAtMs + idleMs;
  const sinceMs = claudePromptCacheSinceMs(args.cache ?? null, turnEndedAtMs, turnStartedAtMs);
  return sinceMs == null ? null : sinceMs + idleMs;
}
/** A provider's size and cache clock are valid only within its own thread. */
export function startsNewProviderContext(event: AgentChatEvent): boolean {
  return event.type === "model_handoff" || event.type === "conversation_reset"
    || (event.type === "system_notice" && event.status === CTO_CONTEXT_REFRESHED_STATUS);
}

/**
 * Only measured context counts. Undefined leaves the previous reading alone.
 * Null discards it after a compaction that reported no replacement size.
 */
export function measuredThreadTokens(event: AgentChatEvent): number | null | undefined {
  if (event.type === "context_compact" && event.state !== "started" && event.state !== "failed") {
    const post = event.postTokens;
    return post != null && Number.isFinite(post) && post >= 0 ? post : null;
  }
  if (event.type === "codex_context_compaction" && event.state === "completed") return null;
  let tokens: number | null | undefined;
  if (event.type === "done") tokens = event.usage?.contextTokens;
  if (event.type === "context_usage" && (!event.state || event.state === "measured")) tokens = event.usage?.totalTokens;
  // The last Codex request includes cached input. The cumulative counter
  // can exceed the model's window many times over.
  if (event.type === "codex_token_usage") tokens = event.usage?.last?.inputTokens;
  return tokens != null && Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/**
 * When the chat's last finished turn ended and started. Walks back only to
 * that turn's start, so it stays cheap while deltas stream; a turn still
 * running is skipped, and the one before it counts.
 */
export function lastFinishedTurnMs(events: readonly AgentChatEventEnvelope[]): { endedAtMs: number | null; startedAtMs: number | null } {
  let endedAtMs: number | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const entry = events[index];
    if (entry?.event && startsNewProviderContext(entry.event)) break;
    if (endedAtMs == null && entry?.event.type === "done") endedAtMs = finiteOrNull(Date.parse(entry.timestamp));
    else if (endedAtMs != null && entry?.event.type === "status" && entry.event.turnStatus === "started") {
      return { endedAtMs, startedAtMs: finiteOrNull(Date.parse(entry.timestamp)) };
    }
  }
  return { endedAtMs, startedAtMs: null };
}
function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}
/**
 * A compacted chat never gets smaller than its fixed part (system prompt,
 * tools, the summary's frame): two measured Claude compactions of 67k and 81k
 * both ended near 5.5k, where 2% alone would promise 1.5k.
 */
const COMPACTED_FLOOR_TOKENS = 5_000;
/** Size after compaction when the chat has none to go by: 2% of the context, never under the floor. */
export function estimateCompactedTokens(contextTokens: number): number {
  return Math.max(COMPACTED_FLOOR_TOKENS, Math.round(contextTokens * 0.02));
}
/** Smallest measured context the offer is worth showing for: Claude Code's own idle-compaction floor. */
export const COMPACT_FIRST_MIN_TOKENS = 200_000;
/**
 * `ADE_COMPACT_FIRST_MIN_TOKENS` lowers that limit for a brain, so the offer
 * can be tried on a small chat. The brain sends it on the session summary;
 * nothing else reads the environment.
 */
export function compactFirstMinTokensFromEnv(env: Record<string, string | undefined>): number | null {
  const parsed = Number(env.ADE_COMPACT_FIRST_MIN_TOKENS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
export type CompactFirstOffer = { provider: string; contextTokens: number; estimatedPostTokens: number; eligibleAt: number; idleMs: number };

type CompactFirstArgs = {
  provider: string;
  /** The chat's model; Pi and OpenCode name its vendor here (their cache window follows it). */
  model?: string | null;
  events: readonly AgentChatEventEnvelope[];
  /** The chat's prompt cache after its last turn (`AgentChatSession.promptCache`), Claude only. */
  cache?: ClaudePromptCache | null;
  /** The resolved window from the brain's summary; overrides the table above. */
  idleMs?: number | null;
  /** Overrides `COMPACT_FIRST_MIN_TOKENS` (`AgentChatSessionSummary.compactFirstMinTokens`). */
  minTokens?: number | null;
  mode?: "ask" | "always" | "never";
};

/** Only measured occupancy is eligible; cumulative turn totals are never used. */
export function compactFirstOffer({ now = Date.now(), ...args }: CompactFirstArgs & { now?: number }): CompactFirstOffer | null {
  const offer = compactFirstCandidate(args);
  return offer && now >= offer.eligibleAt ? offer : null;
}

/**
 * Claude Code's own idle compaction fires at this share of a one-hour cache's
 * life: late enough that the chat is truly idle, early enough that the cache
 * is still warm and the compaction reads the chat at the cached price.
 */
const WARM_IDLE_COMPACT_FRACTION = 0.9;

/**
 * When "Always compact first" compacts an idle chat by itself, as Claude Code
 * does: 54 minutes into a one-hour cache, for a chat at least the offer's
 * size. Null when that does not apply (another mode or provider, a 5-minute or
 * unknown cache, a small chat); the chat then compacts on the next send.
 */
export function warmIdleCompactAtMs(args: CompactFirstArgs): number | null {
  if (args.provider !== "claude" || args.mode !== "always" || args.cache?.ttl !== "1h") return null;
  const offer = compactFirstCandidate(args);
  return offer ? offer.eligibleAt - (1 - WARM_IDLE_COMPACT_FRACTION) * offer.idleMs : null;
}

function compactFirstCandidate({ provider, model, events, cache, idleMs: idleMsOverride, minTokens, mode = "ask" }: CompactFirstArgs): CompactFirstOffer | null {
  if (!compactFirstSupportedProvider(provider) || mode === "never") return null;
  let endedAt: number | null = null;
  let startedAt: number | null = null;
  let measured: number | null = null;
  let lastPost: number | null = null;
  for (const { event, timestamp } of events) {
    if (startsNewProviderContext(event)) {
      startedAt = null;
      endedAt = null;
      lastPost = null;
      measured = null;
      continue;
    }
    if (event.type === "status" && event.turnStatus === "started") {
      endedAt = null;
      startedAt = Date.parse(timestamp);
    }
    if (event.type === "done") endedAt = Date.parse(timestamp);
    const tokens = measuredThreadTokens(event);
    if (tokens === undefined) continue;
    if (event.type === "context_compact" || event.type === "codex_context_compaction") lastPost = tokens;
    measured = tokens;
  }
  if (measured == null || !Number.isFinite(measured) || measured < (minTokens ?? COMPACT_FIRST_MIN_TOKENS) || endedAt == null || !Number.isFinite(endedAt)) return null;
  const idleMs = compactFirstIdleMs({ provider, model, cache, idleMs: idleMsOverride });
  const eligibleAt = compactFirstEligibleAtMs({ provider, model, cache, idleMs: idleMsOverride }, endedAt, Number.isFinite(startedAt) ? startedAt : null);
  if (eligibleAt == null) return null;
  return { provider, contextTokens: measured, estimatedPostTokens: lastPost ?? estimateCompactedTokens(measured), eligibleAt, idleMs };
}
