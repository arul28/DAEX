import {
  userMessageReactionKey,
  type AgentChatEvent,
  type AgentChatProvider,
  type AgentChatReplyTo,
} from "../../../shared/types/chat";
import { extractTypedUserPreviewText } from "../../../shared/chatOutputContext";
import { isPersonAuthoredUserMessage } from "./crossMachineHandoffSource";

const REPLY_TO_PREVIEW_MAX_CHARS = 140;

/** One-line cleaned preview of what the person typed, for a scout's `replyTo` mark. */
export function clipReplyToPreview(text: string): string {
  const flat = extractTypedUserPreviewText(text).replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const chars = Array.from(flat);
  return chars.length > REPLY_TO_PREVIEW_MAX_CHARS
    ? `${chars.slice(0, REPLY_TO_PREVIEW_MAX_CHARS - 1).join("").trimEnd()}…`
    : flat;
}

/**
 * The CTO chat's quiet-turn state: what `noReply` and `react` set, and what
 * each committed event does to it.
 */
export type CtoQuietTurnState = {
  /**
   * Set by `noReply` or `react` (not 👀): this turn's later text is dropped.
   * `review`: ADE's hidden review turn, whose reasoning is dropped too.
   * `reaction`: the reaction is the whole answer, so nothing reopens the turn.
   */
  quiet: { turnId: string | null; review?: true; reaction?: true } | null;
  /**
   * Commands and helpers this turn started that still run. Some providers keep
   * one turn open until they end, so a result can arrive after `noReply`: it
   * is news the CTO may answer, and it reopens the turn.
   */
  runningWork: Set<string>;
  /**
   * Such a result reopened the turn. A lone "." (what a harness that refuses
   * an empty final message makes the CTO write) still never becomes a bubble.
   */
  reopenedByResult: boolean;
  /**
   * The `userMessageReactionKey` of the person's newest message the running
   * turn has read, for `react`. In memory only: after a brain restart `react`
   * refuses and the CTO replies instead.
   */
  reactTarget: string | null;
  /**
   * The newest correction the person wrote that a turn read (`ctoCorrectionExcerpt`).
   * The turn's end takes it: when the turn learned nothing, ADE starts a hidden
   * review turn (`CTO_REVIEW_REASON`).
   */
  correction: string | null;
  /** A review turn's message is in: that turn writes no text, whenever it starts. */
  reviewPending: boolean;
  /**
   * True while a silent background wake (e.g. reaction) is running and has not
   * yet emitted visible text, non-`noReply` tool work, or a user request.
   */
  silentWake: boolean;
  /** A silent wake's opening message is staged: the turn starts with `silentWake: true`. */
  silentWakePending: boolean;
  /** The person's message that started this turn (auto-attached as `replyTo` on replies when known). */
  replyTarget: AgentChatReplyTo | null;
  /** Explicitly chosen by the scout via `replyTo` tool for its next reply; cleared once attached. */
  explicitReplyTo: AgentChatReplyTo | null;
  /**
   * The person wrote again since the model's last step began, as far as the
   * events tell: no tool result has come after it. A reaction the model was
   * already making can't be its answer to that message (`reactToCtoMessage`).
   */
  personWroteSinceStep: boolean;
  /** The running turn already read a message: the person's, or the report or wake that started it. */
  readInTurn: boolean;
  /** Mid-task person messages received during the running turn (used by `replyNow` to auto-link). */
  midTaskTargets: AgentChatReplyTo[];
  /** Mid-task target keys already answered via `replyNow` in this turn. */
  answeredMidTaskKeys: Set<string>;
  /** True once a person-authored message reached the running turn (start or mid-task steer). */
  personWroteInTurn: boolean;
  /** True once the scout replied in visible words or reacted after the newest person message in this turn. */
  personRespondedInTurn: boolean;
  /** True when the turn spawned or messaged a child/helper so silent fallback can choose 👀 vs 👍. */
  delegatedInTurn: boolean;
  /** Target CTO tool name dispatched via `callCtoTool` keyed by tool `itemId` / `logicalItemId` for matching `tool_result` checks. */
  dispatchedCtoTools: Map<string, string>;
};

export function newCtoQuietTurnState(): CtoQuietTurnState {
  return {
    quiet: null,
    runningWork: new Set(),
    reopenedByResult: false,
    reactTarget: null,
    correction: null,
    reviewPending: false,
    silentWake: false,
    silentWakePending: false,
    replyTarget: null,
    explicitReplyTo: null,
    personWroteSinceStep: false,
    readInTurn: false,
    midTaskTargets: [],
    answeredMidTaskKeys: new Set(),
    personWroteInTurn: false,
    personRespondedInTurn: false,
    delegatedInTurn: false,
    dispatchedCtoTools: new Map(),
  };
}

/**
 * Picks the person message a scout's final reply should auto-link to:
 * - If any mid-task message has NOT yet been answered via `replyNow`, link to
 *   the newest unanswered mid-task message (avoiding a misleading `↩` pointing
 *   back to the opening message when the reply answers the message directly above).
 * - Otherwise (no mid-task messages, or all mid-task messages were already
 *   answered via `replyNow`), link to the turn's opening `replyTarget`.
 */
export function resolveCtoFinalReplyTarget(state: CtoQuietTurnState): AgentChatReplyTo | null {
  for (let i = state.midTaskTargets.length - 1; i >= 0; i -= 1) {
    const entry = state.midTaskTargets[i]!;
    if (!state.answeredMidTaskKeys.has(entry.targetKey)) {
      return entry;
    }
  }
  return state.replyTarget;
}

/** What the person wrote to the running turn that no quick reply answered yet, oldest first. */
export function ctoUnansweredPreviews(state: CtoQuietTurnState): string[] {
  return [state.replyTarget, ...state.midTaskTargets].flatMap((target) =>
    target && !state.answeredMidTaskKeys.has(target.targetKey) ? [target.preview] : []);
}

/** The host-continuation reason of the hidden review turn after a correction. */
export const CTO_REVIEW_REASON = "cto_review";

/** ADE's hidden review prompt: never part of the conversation anyone reads back (tails, copies, stories). */
export function isCtoReviewMessage(event: AgentChatEvent): boolean {
  return event.type === "user_message" && event.metadata?.hostContinuation?.reason === CTO_REVIEW_REASON;
}

const CORRECTION_EXCERPT_MAX_CHARS = 400;

/**
 * Words that read as the person correcting the CTO: a "no"/"don't" opening,
 * or "I told you", "you should have", "why did you", "next time", "from now on".
 * Deliberately narrow: a miss costs one unreviewed lesson, a false hit a
 * model turn.
 */
const CORRECTION_PATTERNS: readonly RegExp[] = [
  /^\s*(?:no|nope|wrong|stop|don'?t|do not|never|not like that|that'?s (?:not|wrong)|that is (?:not|wrong))\b/i,
  /\b(?:i (?:told|asked) you|i said (?:to|not)|you (?:should(?:n'?t| not)? have|were supposed to|forgot to|ignored)|why did you|next time|from now on|stop doing|please don'?t|please do not)\b/i,
];

/** The person's message, clipped, when it reads as a correction; else null. */
export function ctoCorrectionExcerpt(text: string | null | undefined): string | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed || !CORRECTION_PATTERNS.some((pattern) => pattern.test(trimmed))) return null;
  const single = trimmed.replace(/\s+/g, " ");
  return single.length > CORRECTION_EXCERPT_MAX_CHARS ? `${single.slice(0, CORRECTION_EXCERPT_MAX_CHARS - 1)}…` : single;
}

/** What the hidden review turn asks. Its text is never shown; only a lesson it saves shows, as the Learned row. */
export function buildCtoReviewPrompt(correction: string): string {
  return [
    "Hidden review (the person does not see this message or any text you write in this turn).",
    `Earlier the person corrected you: "${correction}"`,
    "If that carries a lesson you have not saved yet, fix the cause now: a standing rule → addRule (or sharpen an existing one with replaces); how to do a kind of task → saveSkill; a fact → remember.",
    "Write the lesson as a rule plus one clause of why. If it is already saved, or nothing durable came of it, change nothing.",
    "Do not redo or continue the work, and do not message anyone. End the turn with noReply.",
  ].join("\n");
}

/**
 * Whether the running turn reads this message as the person's: they wrote it
 * (not a wake, a child's report or a resend ADE made), and it reached the turn
 * (not a steer still queued, one that never arrived, or one the turn ended
 * without). An `accepted` steer has reached the turn only on Codex; elsewhere
 * it still waits on the provider, and its `delivered` row comes later.
 */
export function ctoTurnReadsPersonMessage(
  event: Extract<AgentChatEvent, { type: "user_message" }>,
  provider: AgentChatProvider,
): boolean {
  return ctoTurnReadsNewMessage(event, provider) && isPersonAuthoredUserMessage(event.metadata);
}

/**
 * Whether the running turn read a new message from anyone: the person, or a
 * wake such as a child's report arriving while the turn still runs. Either
 * one is news the CTO may answer, so it reopens a turn `noReply` closed.
 */
export function ctoTurnReadsNewMessage(
  event: Extract<AgentChatEvent, { type: "user_message" }>,
  provider: AgentChatProvider,
): boolean {
  return event.deliveryState !== "queued"
    && event.deliveryState !== "failed"
    && event.deliveryState !== "unprocessed"
    && (event.deliveryState !== "accepted" || provider === "codex")
    && !event.metadata?.boardMove
    && !event.metadata?.ctoResend;
}

/** A CTO turn starts: a quiet ending never outlives its turn, unless this is the hidden review turn. */
export function startCtoQuietTurn(state: CtoQuietTurnState): void {
  state.quiet = state.reviewPending ? { turnId: null, review: true } : null;
  state.reviewPending = false;
  state.silentWake = state.silentWakePending;
  state.silentWakePending = false;
}

/**
 * Records a person-authored steer that the provider just started executing
 * (for example Claude's `command_lifecycle: started` on an idle follow-up turn
 * after the previous turn ended right as the mid-task message arrived).
 */
export function noteCtoSteerStarted(
  state: CtoQuietTurnState,
  target: { targetKey: string; preview: string },
): void {
  const key = target.targetKey.trim();
  if (!key) return;
  state.reactTarget = key;
  state.quiet = null;
  state.reviewPending = false;
  state.silentWake = false;
  state.silentWakePending = false;
  state.personWroteInTurn = true;
  state.personRespondedInTurn = false;
  const preview = target.preview.trim();
  if (preview) {
    const replyTarget: AgentChatReplyTo = { targetKey: key, preview };
    if (state.replyTarget && state.replyTarget.targetKey !== key) {
      state.midTaskTargets = [
        ...state.midTaskTargets.filter((entry) => entry.targetKey !== key),
        replyTarget,
      ];
    } else {
      state.replyTarget = replyTarget;
    }
  }
}

const DAEX_CTO_SERVER_RE = /^(?:daex|ade)[-_]cto$/i;
const ACP_TOOL_TITLE_SUFFIX_RE = /\s+\((?:(?:daex|ade)[-_]cto(?:\s+MCP(?:\s+Server)?)?|MCP(?:\s+Server)?)\)$/i;
const MCP_TOOL_TITLE_PREFIX_RE = /^MCP\s+Tool\s+/i;
const DAEX_CTO_TOOL_PREFIX_RE = /^(?:mcp__|mcp:|mcp_)?(?:daex|ade)[-_]cto(?:__|[:./_])/i;
const NAMESPACE_TOOL_PREFIX_RE = /^(?:[\w.-]+(?:__|[:./]))+/;

const DELEGATION_BARE_TOOL_RE = /^(?:spawnChat|messageChat|sendToChat|respondToChat|Agent|subagent)$/i;

type CtoQuietToolMcpSource = { server?: string | null; tool?: string | null } | null | undefined;

function ctoQuietBareToolName(tool: string | null | undefined, mcp?: CtoQuietToolMcpSource): string | null {
  const mcpTool = mcp?.tool?.trim();
  if (mcpTool) {
    const mcpServer = mcp?.server?.trim();
    if (mcpServer && !DAEX_CTO_SERVER_RE.test(mcpServer)) return null;
    return mcpTool;
  }
  if (typeof tool !== "string") return null;
  const normalized = tool
    .trim()
    .replace(ACP_TOOL_TITLE_SUFFIX_RE, "")
    .replace(MCP_TOOL_TITLE_PREFIX_RE, "")
    .trim();
  if (!normalized) return null;
  if (DAEX_CTO_TOOL_PREFIX_RE.test(normalized)) {
    return normalized.replace(DAEX_CTO_TOOL_PREFIX_RE, "");
  }
  return normalized.replace(NAMESPACE_TOOL_PREFIX_RE, "");
}

function extractCallCtoToolTargetName(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const raw = (args as Record<string, unknown>).name;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function resolveQuietTurnEffectiveTool(
  state: CtoQuietTurnState,
  event: Extract<AgentChatEvent, { type: "tool_call" | "tool_result" }>,
): { tool: string | null | undefined; mcp: CtoQuietToolMcpSource } {
  const bare = ctoQuietBareToolName(event.tool, event.mcp);
  if (bare !== "callCtoTool") return { tool: event.tool, mcp: event.mcp };
  const keys = [event.itemId, event.logicalItemId].filter((id): id is string => typeof id === "string" && id.length > 0);
  if (event.type === "tool_call") {
    const dispatched = extractCallCtoToolTargetName(event.args);
    if (dispatched) {
      for (const key of keys) state.dispatchedCtoTools.set(key, dispatched);
      return { tool: dispatched, mcp: null };
    }
  } else {
    for (const key of keys) {
      const dispatched = state.dispatchedCtoTools.get(key);
      if (dispatched) {
        if (event.status !== "running") {
          for (const k of keys) state.dispatchedCtoTools.delete(k);
        }
        return { tool: dispatched, mcp: null };
      }
    }
  }
  return { tool: event.tool, mcp: event.mcp };
}

export function isNoReplyToolName(tool: string | null | undefined, mcp?: CtoQuietToolMcpSource): boolean {
  return ctoQuietBareToolName(tool, mcp) === "noReply";
}

export function isDelegationToolName(tool: string | null | undefined, mcp?: CtoQuietToolMcpSource): boolean {
  const bare = ctoQuietBareToolName(tool, mcp);
  return bare !== null && DELEGATION_BARE_TOOL_RE.test(bare);
}

/**
 * Refusal note when the scout tries to call `noReply` on a turn the person
 * wrote in without replying in words or reacting (e.g. 👀) first.
 */
export function ctoNoReplyRefusal(state: CtoQuietTurnState | undefined): string | null {
  if (!state || state.quiet?.review) return null;
  if (state.personWroteInTurn && !state.personRespondedInTurn) {
    return "Not done: the person wrote in this turn, so you cannot end silently with noReply. Reply briefly in words or call react (for example 👀 while a helper works, or 👍 to acknowledge).";
  }
  return null;
}

/** What `noReply` answers while work of this turn still runs; null when nothing does. */
export function ctoNoReplyRunningNote(state: CtoQuietTurnState | undefined): string | null {
  if (!state || state.quiet?.review || state.runningWork.size === 0) return null;
  return "Quiet for now: write nothing yet. Something you started in this turn still runs. When it ends, tell the person what came of it if they wait for it; if your harness refuses an empty final message, write only \".\"; it is not shown.";
}

/** A command or a helper starts or ends; its end reopens a turn `noReply` closed. */
function noteCtoRunningWork(state: CtoQuietTurnState, event: AgentChatEvent): void {
  const key = event.type === "command"
    ? event.logicalItemId ?? event.itemId
    : event.type === "subagent_started" || event.type === "subagent_result"
      ? event.taskId
      : null;
  if (!key) return;
  if (event.type === "subagent_started" || (event.type === "command" && event.status === "running")) {
    state.runningWork.add(key);
    return;
  }
  if (!state.runningWork.delete(key)) return;
  if (state.quiet && !state.quiet.review && !state.quiet.reaction) {
    state.quiet = null;
    state.reopenedByResult = true;
  }
}

export type CtoSilentPersonTurnFallback =
  | { kind: "reaction"; targetKey: string; emoji: "👀" | "👍" }
  | { kind: "text"; text: string };

/**
 * Fallback response emitted right before `done` when a CTO turn where the
 * person wrote finishes cleanly (`completed`) with neither visible words nor
 * a reaction (across any provider).
 */
export function ctoSilentPersonTurnFallback(
  state: CtoQuietTurnState | undefined,
  event: Extract<AgentChatEvent, { type: "done" }>,
): CtoSilentPersonTurnFallback | null {
  if (event.status !== "completed" || !state || state.quiet?.review) return null;
  if (!state.personWroteInTurn || state.personRespondedInTurn) return null;
  // Codex's turn-completion path can clear `reactTarget` when marking the
  // session idle just before committing `done`, so also check the turn's
  // recorded person-message targets.
  const targetKey = state.reactTarget
    ?? state.midTaskTargets[state.midTaskTargets.length - 1]?.targetKey
    ?? state.replyTarget?.targetKey
    ?? null;
  if (targetKey) {
    return {
      kind: "reaction",
      targetKey,
      emoji: state.delegatedInTurn ? "👀" : "👍",
    };
  }
  return {
    kind: "text",
    text: state.delegatedInTurn ? "Passed that along — I'll follow up once it's done." : "Got it.",
  };
}

/**
 * Whether the turn a `done` with this id ends was closed quietly (`noReply`,
 * a reaction, the hidden review). Read before `stepCtoQuietTurn` clears it;
 * the same match it clears on.
 */
export function ctoTurnEndsQuiet(state: CtoQuietTurnState | undefined, turnId: string): boolean {
  if (state?.silentWake || state?.reopenedByResult) return true;
  const quiet = state?.quiet;
  return Boolean(quiet && (!quiet.turnId || quiet.turnId === turnId));
}

/**
 * Applies one committed event to the state, in place. Returns true when the
 * event must be dropped: text the CTO wrote after ending its turn quietly, or
 * anything it wrote or thought in the hidden review turn.
 */
export function stepCtoQuietTurn(state: CtoQuietTurnState, event: AgentChatEvent, provider: AgentChatProvider): boolean {
  noteCtoRunningWork(state, event);
  // The model reads what waited together with a tool's result.
  if ((event.type === "tool_result" && !event.parentItemId) || (event.type === "command" && event.status !== "running")) {
    state.personWroteSinceStep = false;
  }
  if (event.type === "done") {
    state.reactTarget = null;
    state.reviewPending = false;
    state.silentWake = false;
    // A staged wake can outlive a `done` from the turn before it: the steer is
    // already queued and its own turn still starts, so only a started turn (or
    // a person writing, or a failed steer) clears the staged flag.
    state.replyTarget = null;
    state.explicitReplyTo = null;
    state.personWroteSinceStep = false;
    state.readInTurn = false;
    state.midTaskTargets = [];
    state.answeredMidTaskKeys.clear();
    state.personWroteInTurn = false;
    state.personRespondedInTurn = false;
    state.delegatedInTurn = false;
    state.dispatchedCtoTools.clear();
    state.runningWork.clear();
    state.reopenedByResult = false;
    // A turn the person stopped starts no hidden review.
    if (event.status === "interrupted") state.correction = null;
    if (state.quiet && (!state.quiet.turnId || event.turnId === state.quiet.turnId)) state.quiet = null;
    return false;
  }
  if (event.type === "user_message") {
    const key = userMessageReactionKey(event);
    if (ctoTurnReadsPersonMessage(event, provider)) {
      // What starts a turn is what the model reads first. A message can also be reported twice.
      if (key !== state.reactTarget) state.personWroteSinceStep = state.readInTurn;
      state.reactTarget = key;
      state.reviewPending = false;
      state.silentWake = false;
      state.silentWakePending = false;
      state.personWroteInTurn = true;
      state.personRespondedInTurn = false;
      const preview = clipReplyToPreview(event.displayText?.trim() || event.text);
      if (key && preview) {
        const target: AgentChatReplyTo = { targetKey: key, preview };
        if (event.metadata?.ctoMidTask === true || (state.replyTarget && state.replyTarget.targetKey !== key)) {
          state.midTaskTargets = [
            ...state.midTaskTargets.filter((entry) => entry.targetKey !== key),
            target,
          ];
        } else {
          state.replyTarget = target;
        }
      }
      const correction = ctoCorrectionExcerpt(event.text);
      if (correction) state.correction = correction;
    } else if (event.metadata?.hostContinuation?.reason === CTO_REVIEW_REASON) {
      // ADE's hidden review: the turn that reads it writes nothing visible.
      // It is a wake the turn reads, so it must not reopen itself below.
      state.quiet = { turnId: null, review: true };
      state.reviewPending = true;
      return false;
    } else if (key && key === state.reactTarget) {
      // The target steer turned out unread (the turn ended first, or it failed).
      state.reactTarget = null;
    }
    // The turn read something new (the person, or a child reporting with its
    // proof mid-turn): what comes next may answer it.
    if (ctoTurnReadsNewMessage(event, provider)) {
      state.readInTurn = true;
      // A non-person wake (child report, schedule, follow, stall nudge) arriving
      // after the previous person message was already answered — or on a fresh
      // wake turn after a turn that ended without `done` — must not inherit an
      // old person message as `replyTo` for a late notice.
      if (
        !ctoTurnReadsPersonMessage(event, provider)
        && (state.personRespondedInTurn || !state.personWroteInTurn || state.reactTarget === null)
      ) {
        state.replyTarget = null;
        state.explicitReplyTo = null;
        state.midTaskTargets = [];
        state.answeredMidTaskKeys.clear();
        state.personWroteInTurn = false;
        state.personRespondedInTurn = false;
        state.delegatedInTurn = false;
      }
      state.quiet = null;
    }
    return false;
  }
  if (event.type === "user_message_reaction") {
    state.silentWake = false;
    state.silentWakePending = false;
    if (state.personWroteInTurn) state.personRespondedInTurn = true;
    return false;
  }
  if (event.type === "subagent_started") {
    state.silentWake = false;
    state.silentWakePending = false;
    state.delegatedInTurn = true;
    return false;
  }
  if (event.type === "tool_call" || event.type === "tool_result") {
    const effective = resolveQuietTurnEffectiveTool(state, event);
    if (state.silentWake) {
      if (isNoReplyToolName(effective.tool, effective.mcp)) return true;
      state.silentWake = false;
      state.silentWakePending = false;
    }
    if (event.type === "tool_call" && isDelegationToolName(effective.tool, effective.mcp)) {
      state.delegatedInTurn = true;
    }
    return false;
  }
  if (
    event.type === "error"
    || (
      state.silentWake
      && (
        event.type === "cto_learned"
        || event.type === "approval_request"
        || event.type === "ade_card"
      )
    )
  ) {
    state.silentWake = false;
    state.silentWakePending = false;
    return false;
  }
  if (event.type === "reasoning" && state.silentWake) {
    return true;
  }
  if ((event.type === "text" || (event.type === "reasoning" && state.quiet?.review)) && state.quiet) {
    const eventTurnId = event.turnId?.trim() || null;
    if (!state.quiet.turnId || !eventTurnId || eventTurnId === state.quiet.turnId) return true;
  }
  if (event.type === "text" && state.reopenedByResult) {
    if (/^[\s.]*$/.test(event.text)) return true;
    state.reopenedByResult = false;
  }
  if (event.type === "text" && event.text.trim().length > 0) {
    state.silentWake = false;
    state.silentWakePending = false;
    if (state.personWroteInTurn) state.personRespondedInTurn = true;
  }
  return false;
}

/**
 * Recovers the target key of a person's mid-task message that landed right
 * before the previous turn ended and is now being processed in the immediately
 * following turn (for example a Claude inline steer consumed by the idle reader
 * after the prior turn already emitted `done`). Refuses if a non-person wake,
 * schedule, background subagent completion, or a second `done` intervened.
 */
export function ctoPendingMidTaskReactTarget(
  events: readonly AgentChatEvent[],
  provider: AgentChatProvider,
): string | null {
  let doneCount = 0;
  const answeredKeys = new Set<string>();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "done") {
      doneCount += 1;
      if (doneCount > 1) return null;
      continue;
    }
    if (doneCount === 0) {
      if (event.type === "scheduled_work_update" || event.type === "subagent_result") return null;
      if (event.type === "user_message" && ctoTurnReadsNewMessage(event, provider)) {
        return ctoTurnReadsPersonMessage(event, provider) ? userMessageReactionKey(event) : null;
      }
      continue;
    }
    if (event.type === "text" && event.replyTo?.targetKey) {
      answeredKeys.add(event.replyTo.targetKey);
      continue;
    }
    if (event.type === "user_message_reaction" && event.targetKey && !event.fallback) {
      answeredKeys.add(event.targetKey);
      continue;
    }
    if (event.type === "user_message" && ctoTurnReadsPersonMessage(event, provider)) {
      const isMidTaskSteer = event.metadata?.ctoMidTask === true
        || event.deliveryState === "inline"
        || (Boolean(event.steerId) && event.deliveryState === "accepted");
      if (!isMidTaskSteer) return null;
      const key = userMessageReactionKey(event);
      return key && !answeredKeys.has(key) ? key : null;
    }
  }
  return null;
}

/**
 * The message a turn that read nothing from the person may still react to:
 * the person's newest message carrying the CTO's 👀, so the 👀 can become ✅
 * (or another reaction) once the look it promised is done, in a later turn or
 * after a restart. Null when no 👀 of the CTO's stands.
 */
export function ctoLookingReactTarget(events: readonly AgentChatEvent[], provider: AgentChatProvider): string | null {
  const reactionByKey = new Map<string, string>();
  const personKeys: string[] = [];
  for (const event of events) {
    if (event.type === "user_message_reaction") {
      reactionByKey.set(event.targetKey, event.emoji);
    } else if (event.type === "user_message" && ctoTurnReadsPersonMessage(event, provider)) {
      const key = userMessageReactionKey(event);
      if (key) personKeys.push(key);
    }
  }
  for (let index = personKeys.length - 1; index >= 0; index -= 1) {
    const key = personKeys[index]!;
    if (reactionByKey.get(key) === "👀") return key;
  }
  return null;
}
