import type { AgentChatHostContinuationReason, AgentChatPlanUsage, AgentChatUsageAccount, AgentChatUsageConfidence } from "./chat";
import type { UsageSpeed } from "./usage";

// ---------------------------------------------------------------------------
// Per-turn usage ledger (machine-local; the router's input)
// ---------------------------------------------------------------------------

/** What started a turn, independent of whether its session has a parent. */
export type TurnUsageTrigger =
  | AgentChatHostContinuationReason
  | "pr_watch" | "pr_ship" | "terminal_watch" | "scheduled" | "automation"
  | "claude_idle" | "resume_turn"
  | "child_report" | "parent_dispatch" | "agent_relay" | "bot_reply"
  | "board_move" | "usage_limit_resume" | "remote_mcp" | "helper" | "prompt" | "unknown";

/**
 * One finished chat turn as the machine-local usage ledger records it.
 *
 * Token fields use one meaning for every provider: `inputTokens` is the
 * uncached input only, so input + cache read + cache write is the whole input
 * side. Codex reports input with the cached part inside it; the ledger takes
 * that part out before it writes the row.
 *
 * The ledger writes every field on every row. A field it could not learn is
 * null, never absent.
 */
export type AdeTurnUsageRecord = {
  v: 1;
  /** `<sessionId>:<turnId>`, the key an amendment names. */
  key: string;
  /** ISO time the turn finished. */
  at: string;
  /** ISO time ADE first saw an event for the turn, when it saw one. */
  startedAt: string | null;
  sessionId: string;
  turnId: string;
  /** Absent on older rows. A prompt has no recognized automatic trigger. */
  trigger?: TurnUsageTrigger;
  /** Disk only. Omitted on legacy rows collected under the explicit host override. */
  triggerScope?: string;
  projectRoot: string | null;
  laneId: string | null;
  surface: string | null;
  /** Set on a chat that another chat spawned (a delegated worker). */
  parentSessionId: string | null;
  /**
   * `"cto"` on a scout's own never-ending chat (`AgentChatSession.identityKey`).
   * Written only when set, so a row without it is an ordinary chat or predates it.
   */
  identityKey?: string | null;
  /**
   * The scout this chat is (its own `botId`, else the project CTO's id).
   * Written only when set; rows written before it existed leave it out.
   */
  botId?: string | null;
  /**
   * Set only on a side call: a background helper request a chat made outside
   * its own turns (a title, a next-prompt suggestion, a summary, a memory
   * merge), named by its task. `sessionId` is the chat it ran for, so its
   * cost belongs to that chat. Its cache split is often unknown (null).
   */
  helperTask?: string | null;
  provider: string;
  status: "completed" | "interrupted" | "failed";
  /** The model the session asked for (its model id, else its model token). */
  requestedModel: string | null;
  /** The model that answered, when the runtime or a later reconcile reports it. */
  servedModel: string | null;
  reasoningEffort: string | null;
  account: AgentChatUsageAccount | null;
  /**
   * Join key for `UsageAccount.id` in a usage snapshot: `<provider>:<instanceId>`,
   * else `<provider>:<email>`, else `<provider>:local` (see `usageAccountId`).
   * Always set: a turn with no account identity gets `<provider>:local`.
   */
  accountKey: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  /** Input side of the turn's last request: what the next request starts from. */
  contextTokens: number | null;
  contextWindow: number | null;
  requestCount: number | null;
  /** Tokens that the turn's subagents and helper agents reported. Not in the fields above. */
  subagentTokens: number | null;
  /** The provider's own bill for the turn, or ADE's list-price figure (see `costSource`). */
  costUsd: number | null;
  costSource: "provider" | "list_price" | null;
  /**
   * The turn priced at the served model's public API list price, whatever the
   * account pays. This is the one currency that compares a subscription turn
   * with an API-key turn. Null when models.dev has no list price for the model.
   */
  apiEquivalentUsd: number | null;
  /**
   * The service tier the turn billed at (Codex Fast/Ultrafast, Claude fast
   * mode). `apiEquivalentUsd` is priced at it. Absent on rows written before
   * ADE recorded it, which read as standard.
   */
  speed?: UsageSpeed;
  planUsage: AgentChatPlanUsage[] | null;
  /**
   * Factory credits that the Droid session had used when this turn ended.
   * The turn writes null; a later Factory amendment fills it in.
   */
  factoryCreditsSessionTotal: number | null;
  usageConfidence: AgentChatUsageConfidence | null;
  durationMs: number | null;
  /**
   * Context compactions the provider finished during the turn (a
   * `context_compact` that is not `started`, or a completed
   * `codex_context_compaction`), counted once per compaction id. A row written
   * before this field existed reads back as 0.
   */
  compactions: number;
};

/** A later correction to a ledger row, written as its own line. */
export type AdeTurnUsageAmendment = {
  v: 1;
  amend: string;
  at: string;
  source: "cursor_dashboard" | "factory_sessions";
  patch: Partial<Omit<AdeTurnUsageRecord, "v" | "key" | "sessionId" | "turnId">>;
};

/** One quota reading, written only when the percent or the reset time changes. */
export type AdeQuotaSample = {
  v: 1;
  at: string;
  provider: string;
  /** `UsageWindow.accountId`, or `<provider>:local` when the host sent none. */
  accountId: string;
  windowType: string;
  /**
   * The window's own name when a provider splits a type into independent
   * buckets (`UsageWindow.label`, Antigravity's "Weekly · Gemini"). Readings
   * of two buckets of one type must not enter one history.
   */
  bucket?: string;
  percentUsed: number;
  resetsAt: string;
};

/** Totals for one group of ledger rows (for example one provider and model). */
export type AdeTurnUsageSummaryRow = {
  /** Available when grouping by trigger. Older records count as unknown. */
  trigger?: TurnUsageTrigger;
  provider: string;
  /** Null unless the summary groups by account. */
  accountKey: string | null;
  model: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** cache read / (input + cache read + cache write), or null with no input side. */
  cacheHitRatio: number | null;
  apiEquivalentUsd: number;
  /** Turns that had an API list price. */
  pricedTurns: number;
  providerCostUsd: number;
  planUsage: AgentChatPlanUsage[];
  medianContextTokens: number | null;
  maxContextTokens: number | null;
  /** Turns where the served model differs from the requested model. */
  servedModelMismatches: number;
  // The fields below are set only on `groupBy: "session"` rows.
  sessionId?: string | null;
  laneId?: string | null;
  /** The chat's title from its own project's database (any project this computer lists), else null (a deleted chat, or a project no longer listed). */
  sessionTitle?: string | null;
  /** True when the chat belongs to the calling project, so the caller can open it. */
  inProject?: boolean;
  /** The chat's surface as the ledger recorded it: `"work"`, `"automation"`, or `"personal"`. */
  surface?: string | null;
  /** `"cto"` on a scout's own chat. */
  identityKey?: string | null;
  /** True when another chat spawned this one (a delegated worker). */
  isSubagent?: boolean;
  orchestrationParentSessionId?: string | null;
  /** Title of the parent chat or scout that spawned this subagent, when in the calling project. */
  parentSessionTitle?: string | null;
  /**
   * Turns whose context crossed the model's long-context price tier (272k for
   * OpenAI models, 200k for Claude and Gemini), where input costs about twice
   * as much. Zero for a model with no known tier.
   */
  longContextTurns?: number;
  /** This row's part of the filtered set's tokens (input side + output), 0 to 1. */
  shareOfTokens?: number;
  /** This row's part of the filtered set's API-equivalent dollars, 0 to 1. */
  shareOfUsd?: number;
  /** ISO time of the row's newest turn. */
  lastAt?: string | null;
  /** The name of the project the chat ran in (its listed name, else its folder's name), or the scouts' or personal chats' home. */
  projectName?: string | null;
  /** The project's id on this computer, when it is a listed project. */
  projectId?: string | null;
  /** What `projectName` names: a project, the scouts' home, personal chats, or null when the project is no longer listed. */
  projectKind?: AdeTurnUsageProjectKind | null;
  /** The scout this chat belongs to: its own, else the scout at the top of its parent chain. */
  botId?: string | null;
  /** What kind of chat this is, for its subtitle. */
  role?: AdeTurnUsageSessionRole;
  /** The chat at the top of a subagent's parent chain (the ledger's own rows), when it differs from `sessionId`. */
  rootSessionId?: string | null;
  /** That chat's title, when it can be read. */
  rootSessionTitle?: string | null;
  /** Background helper calls (side calls) made for this chat; not in `turns`, but their cost is in the totals. */
  helperCalls?: number;
  /** API-equivalent dollars of those helper calls (already inside `apiEquivalentUsd`). */
  helperUsd?: number;
  /**
   * A link that opens this chat where it lives: a scout's page, or the chat
   * in its project on this computer (an owned session link). Null when no
   * link can reach it (a project no longer listed, an unknown scout).
   */
  link?: string | null;
};

/** Where a summarized chat ran (`AdeTurnUsageSummaryRow.projectKind`). */
export type AdeTurnUsageProjectKind = "project" | "scouts" | "personal";

/** What kind of chat a summarized row is (`AdeTurnUsageSummaryRow.role`). */
export type AdeTurnUsageSessionRole = "chat" | "scout" | "subagent" | "automation" | "personal";

/**
 * What one percent of a subscription window cost, learned from the quota
 * readings and the ledger rows between them.
 *
 * The ledger sees ADE turns only. Other clients on the same login (a terminal
 * Claude Code, the Cursor IDE) also move the percent, so `usdPerPercent` is a
 * lower bound. That is the safe side for headroom: the true headroom is at
 * least `headroomUsd`.
 */
export type AdeQuotaBurnRate = {
  provider: string;
  accountId: string;
  windowType: string;
  /** The bucket this rate is for, when the provider splits a type (`UsageWindow.label`). */
  bucket?: string;
  /** API-equivalent dollars of ADE turns for each percent the window moved. */
  usdPerPercent: number | null;
  turnsPerPercent: number | null;
  /** Percent points that the estimate covers. */
  observedPercent: number;
  observedUsd: number;
  observedTurns: number;
  latestPercentUsed: number | null;
  latestResetsAt: string | null;
  headroomUsd: number | null;
  confidence: "none" | "low" | "medium" | "high";
};

/** How `usage.getTurnUsageSummary` groups ledger rows. The CLI, the service, and the action contract read this list. */
export const ADE_TURN_USAGE_GROUP_BY = ["provider", "provider_model", "provider_account_model", "session", "trigger"] as const;

export type AdeTurnUsageGroupBy = (typeof ADE_TURN_USAGE_GROUP_BY)[number];

/** The grouping a summary uses when the caller names none. */
export const DEFAULT_ADE_TURN_USAGE_GROUP_BY: AdeTurnUsageGroupBy = "provider_account_model";

/** The most days of ledger one summary reads. */
export const ADE_TURN_USAGE_MAX_DAYS = 90;
/** The days of ledger a summary reads when the caller names none. */
export const ADE_TURN_USAGE_DEFAULT_DAYS = 7;
/** The most newest rows one summary returns in `recent`. */
export const ADE_TURN_USAGE_MAX_RECENT = 200;
/** The most grouped rows one summary returns when the caller sets `limit`. */
export const ADE_TURN_USAGE_MAX_LIMIT = 200;

/**
 * True for a side call (`helperTask`): a background helper request, real
 * spend filed under its chat but not one of the chat's turns. Every reader
 * that counts turns, or keeps helpers out, asks this.
 */
export function isTurnUsageSideCall(row: Pick<AdeTurnUsageRecord, "helperTask">): boolean {
  return Boolean(row.helperTask);
}

export function isAdeTurnUsageGroupBy(value: unknown): value is AdeTurnUsageGroupBy {
  return typeof value === "string" && (ADE_TURN_USAGE_GROUP_BY as readonly string[]).includes(value);
}

export type GetTurnUsageSummaryArgs = {
  /** Days of ledger to read, 1 to `ADE_TURN_USAGE_MAX_DAYS`. Defaults to `ADE_TURN_USAGE_DEFAULT_DAYS`. */
  days?: number;
  /** Defaults to `DEFAULT_ADE_TURN_USAGE_GROUP_BY`. */
  groupBy?: AdeTurnUsageGroupBy;
  /**
   * Also return up to this many of the newest rows (max `ADE_TURN_USAGE_MAX_RECENT`).
   * A project scope returns only its own project's rows; the totals stay machine-wide.
   */
  recent?: number;
  /** Only this provider's turns (`"codex"`, `"claude"`, ...). Burn rates are filtered the same way. */
  provider?: string;
  /** Only this account's turns (`AdeTurnUsageRecord.accountKey`, the snapshot's `UsageAccount.id`). */
  accountId?: string;
  /**
   * Exact window start in epoch ms (for example a weekly window's reset minus
   * seven days). Overrides `days`; clamped to `ADE_TURN_USAGE_MAX_DAYS` back.
   */
  sinceMs?: number;
  /** At most this many grouped rows, largest first (max `ADE_TURN_USAGE_MAX_LIMIT`). Shares stay computed over every row. */
  limit?: number;
};

/** One computer's part of a provider's tokens over the summary's window, from the account's synced rollups. */
export type AdeTurnUsageMachineShare = {
  machineKey: string;
  machineName: string;
  isLocal: boolean;
  totalTokens: number;
  /** API-equivalent dollars the machine's transcripts add up to. */
  apiEquivalentUsd: number;
  /** 0 to 1 of the listed machines' tokens. */
  shareOfTokens: number;
};

/** `usage.getTurnUsageSummary`: the router's view of what this machine's turns cost. */
export type AdeTurnUsageLedgerSummary = {
  /** False when this host keeps no ledger (an in-process test host, an older brain). */
  available: boolean;
  since: string;
  until: string;
  turns: number;
  groupBy: AdeTurnUsageGroupBy;
  rows: AdeTurnUsageSummaryRow[];
  burnRates: AdeQuotaBurnRate[];
  recent?: AdeTurnUsageRecord[];
  /**
   * Every computer on the account and its part of the tokens (of `provider`
   * when the caller filters by one), largest first. From transcript rollups,
   * so it covers turns outside DAEX too. Absent when the host cannot read them.
   */
  machines?: AdeTurnUsageMachineShare[];
  /** Rows the `limit` left out. */
  omittedRows?: number;
  /** Providers with at least one turn in the time window (before any `provider` filter), largest token share first. */
  providers?: string[];
};
