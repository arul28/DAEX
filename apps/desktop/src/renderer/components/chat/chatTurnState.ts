import { sessionTurnLive } from "../../../shared/sessionStatusPresentation";
import { userMessageOpensOwnTurn } from "../../../shared/chatTranscript";
import type {
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatSessionSummary,
  TerminalSessionSummary,
} from "../../../shared/types";

function chatEventEndsTurn(event: AgentChatEventEnvelope["event"]): boolean {
  return event.type === "done" || (event.type === "status" && event.turnStatus !== "started");
}

function eventTurnIdOf(event: AgentChatEventEnvelope["event"]): string | null {
  if (!("turnId" in event) || typeof event.turnId !== "string") return null;
  const trimmed = event.turnId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The user message at `index` when it opened a turn of its own (`userMessageOpensOwnTurn`), else null. */
export function parentUserMessageAt(
  events: readonly AgentChatEventEnvelope[],
  index: number,
): Extract<AgentChatEvent, { type: "user_message" }> | null {
  const event = events[index]?.event;
  return event?.type === "user_message" && userMessageOpensOwnTurn(events, index) ? event : null;
}

export function findUserMessageForTurn(
  events: AgentChatEventEnvelope[],
  turnId: string,
): Extract<AgentChatEvent, { type: "user_message" }> | null {
  let turnAnchor = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!.event;
    if ("turnId" in event && event.turnId === turnId) {
      turnAnchor = index;
      break;
    }
  }
  if (turnAnchor < 0) return null;

  for (let index = turnAnchor; index >= 0; index -= 1) {
    const event = events[index]!.event;
    const parent = parentUserMessageAt(events, index);
    if (
      parent
      && typeof parent.text === "string"
      && parent.text.trim().length > 0
      && (!parent.turnId || parent.turnId === turnId)
    ) {
      return parent;
    }
    if (
      index < turnAnchor
      && chatEventEndsTurn(event)
      && (!("turnId" in event) || event.turnId !== turnId)
    ) {
      break;
    }
  }
  return null;
}

/** Terminal transcript evidence outranks an eventually-consistent summary. */
export function transcriptLatestTurnIsTerminal(events: readonly AgentChatEventEnvelope[]): boolean {
  let terminalIndex = -1;
  let terminalTurnId: string | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!.event;
    if (!chatEventEndsTurn(event)) continue;
    terminalIndex = index;
    terminalTurnId = eventTurnIdOf(event);
    break;
  }
  if (terminalIndex < 0) return false;

  for (let index = terminalIndex + 1; index < events.length; index += 1) {
    const event = events[index]!.event;
    if (event.type === "status" && event.turnStatus === "started") return false;
    if (event.type === "user_message") return false;
    const eventTurnId = eventTurnIdOf(event);
    if (eventTurnId && eventTurnId !== terminalTurnId) return false;
  }
  return true;
}

/**
 * Whether the transcript ends inside a turn that never wrote a terminal event
 * (`done` or terminal `status`) — e.g. its cloud computer slept or its brain
 * restarted mid-reply. Ignores silent turns, inline steers appended to an
 * earlier turn, failed/unprocessed/queued steer rows, late trailing events for
 * the already-ended turn, and turnless out-of-turn ACP background wakeups
 * (e.g. Antigravity swarm/subagent/timer updates streamed outside `session/prompt`).
 */
export function transcriptHasUnfinishedTurn(events: readonly AgentChatEventEnvelope[]): boolean {
  let sawTurnOpeningUserMessage = false;
  const workTurnIds = new Set<string>();
  const hasForeignWorkTurn = (boundaryTurnId: string | null): boolean => {
    for (const workTurnId of workTurnIds) {
      if (workTurnId !== boundaryTurnId) return true;
    }
    return false;
  };
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!.event;
    if (chatEventEndsTurn(event)) {
      return sawTurnOpeningUserMessage || hasForeignWorkTurn(eventTurnIdOf(event));
    }
    if (event.type === "status" && event.turnStatus === "started") {
      if (event.silentTurn !== true) return true;
      // An unfinished silent turn must not mask a real turn cut short after it.
      return sawTurnOpeningUserMessage || hasForeignWorkTurn(eventTurnIdOf(event));
    }
    if (event.type === "user_message") {
      if (
        event.deliveryState === "failed"
        || event.deliveryState === "unprocessed"
        || event.deliveryState === "queued"
      ) {
        continue;
      }
      if (userMessageOpensOwnTurn(events, index)) sawTurnOpeningUserMessage = true;
      continue;
    }
    if (
      event.type === "text"
      || event.type === "reasoning"
      || event.type === "command"
      || event.type === "tool_call"
      || event.type === "tool_result"
      || event.type === "file_change"
    ) {
      const turnId = eventTurnIdOf(event);
      if (turnId) workTurnIds.add(turnId);
    }
  }
  return sawTurnOpeningUserMessage || workTurnIds.size > 0;
}

/**
 * Whether to show the calm cut-short composer strip for a cloud chat whose
 * last turn ended without a terminal event. Suppresses when the chat is active,
 * resuming on a usage limit, has live working background tasks while awake, or
 * is mid-send/wake/awaiting input.
 */
export function resolveCloudTurnCutShort(args: {
  hasSession: boolean;
  renderedMatchesSelected: boolean;
  subagentView: boolean;
  turnActive: boolean;
  usageLimitLive: boolean;
  cloudBackgroundWorking: boolean;
  sendStarting: boolean;
  launchStartingFirstTurn: boolean;
  cloudWaking: boolean;
  cloudQueueWait: boolean;
  awaitingInput: boolean;
  closingInput: boolean;
  computerGone: boolean;
  chatCold: boolean;
  detachedFromTail: boolean;
  cloudConversationPending: boolean;
  sending: boolean;
  optimisticOutgoing: boolean;
  isCloudChat: boolean;
  computerResting: boolean;
  /** The account says the computer is on: a window that lost its link must not call it asleep. */
  computerOn?: boolean;
  /** It goes through a planned change, or just came back from one: its own strip speaks, and DAEX there continues the turn. */
  changing?: boolean;
  /**
   * True while an awake cloud chat has not yet settled a live history read for
   * its current open/connection (e.g. showing a stale disk/RAM/saved-copy tail
   * while `openBundle` / live reconnect is still in flight). Suppresses false
   * `"stopped"` flashes without hiding `"slept"` for resting computers.
   */
  awaitingLiveHistory?: boolean;
  events: readonly AgentChatEventEnvelope[];
}): "slept" | "stopped" | null {
  if (
    !args.hasSession
    || !args.renderedMatchesSelected
    || args.subagentView
    || args.turnActive
    || args.usageLimitLive
    || args.cloudBackgroundWorking
    || args.sendStarting
    || args.launchStartingFirstTurn
    || args.cloudWaking
    || args.cloudQueueWait
    || args.awaitingInput
    || args.closingInput
    || args.computerGone
    || args.changing
    || args.chatCold
    || args.detachedFromTail
    || args.cloudConversationPending
    || args.sending
    || args.optimisticOutgoing
    || args.events.length === 0
    || !args.isCloudChat
  ) {
    return null;
  }
  if (!transcriptHasUnfinishedTurn(args.events)) return null;
  if (args.computerResting) return args.computerOn ? null : "slept";
  if (args.awaitingLiveHistory) return null;
  return "stopped";
}

/**
 * The brain says the chat is idle, in a summary at least as new as the
 * transcript's last event: the transcript's open turn ended with no end event
 * (its brain restarted, or its ADE Cloud computer slept mid-turn). The Work
 * row reads the same summary. A turn that starts after the summary was read
 * has a newer event (or patched the summary active), so it still shows.
 */
export function summarySaysTurnEnded(
  events: AgentChatEventEnvelope[],
  summary: AgentChatSessionSummary | null | undefined,
): boolean {
  if (!summary || summary.status === "active" || summary.currentTurnStartedAt || summary.awaitingInput === true) return false;
  const last = events[events.length - 1];
  if (!last) return false;
  const summaryAt = Date.parse(summary.lastActivityAt);
  const lastAt = Date.parse(last.timestamp);
  return Number.isFinite(summaryAt) && Number.isFinite(lastAt) && lastAt <= summaryAt;
}

/**
 * The chat's Work row, read from its own machine, says no turn runs, and it
 * is at least as new as the transcript's last event. The pane then shows what
 * the row shows: after a wake or a reconnect nothing else re-reads the
 * summary, and a turn that ended with no end event would read as running for
 * as long as the pane stays open. A saved copy (its computer asleep) is left
 * to the sleep rule; a send or a turn started elsewhere adds a newer event, so
 * it still shows until the row catches up.
 */
export function rowSaysTurnEnded(
  events: readonly AgentChatEventEnvelope[] | undefined,
  row: Pick<TerminalSessionSummary, "cloudSavedCopy" | "currentTurnStartedAt" | "chatIdleSinceAt" | "endedAt" | "lastActivityAt"> | null | undefined,
): boolean {
  if (!row || row.cloudSavedCopy === true || sessionTurnLive(row)) return false;
  const last = events?.[events.length - 1];
  if (!last) return false;
  const rowAt = Math.max(
    ...[row.chatIdleSinceAt, row.lastActivityAt, row.endedAt].map((at) => (at ? Date.parse(at) : Number.NaN)).filter(Number.isFinite),
  );
  const lastAt = Date.parse(last.timestamp);
  return Number.isFinite(rowAt) && Number.isFinite(lastAt) && lastAt <= rowAt;
}

export function resolveTurnActive(
  events: AgentChatEventEnvelope[],
  derivedTurnActive: boolean,
  summary: AgentChatSessionSummary | null | undefined,
): boolean {
  if (derivedTurnActive) return !summarySaysTurnEnded(events, summary);
  if (summary?.silentTurn === true) return false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!.event;
    if (event.type === "done") break;
    if (event.type === "status") {
      if (event.silentTurn === true) return false;
      break;
    }
  }
  return events.length > 0
    && summary?.status === "active"
    && summary.awaitingInput !== true
    && !transcriptLatestTurnIsTerminal(events);
}

function turnMarkKey(envelope: AgentChatEventEnvelope): string | null {
  const event = envelope.event;
  if (event.type !== "status" && event.type !== "done" && event.type !== "error") return null;
  const turnId = eventTurnIdOf(event) ?? "";
  const status = event.type === "status" ? event.turnStatus : event.type === "done" ? event.status : "";
  return `${envelope.timestamp}|${event.type}|${turnId}|${status}`;
}

/** The newest turn mark (status, done or error) in a transcript, as a key `chatSendStartPhase` matches. */
export function newestTurnMarkKey(events: readonly AgentChatEventEnvelope[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const key = turnMarkKey(events[index]!);
    if (key) return key;
  }
  return null;
}

export type ChatSendStartPhase = "awaiting" | "starting" | "running" | "ended";

/**
 * Where an open send stands in the transcript. `awaiting`: the transcript
 * does not have its user message yet (found by `clientSendId`); `starting`:
 * it has, with no turn mark (status, done or error) after it; then `running`
 * or `ended` by the newest mark after it. A host that writes no
 * `clientSendId` is read from the newest mark after the one the transcript
 * held when the send went. Walks back from the end and stops at the message
 * (or that mark), so it reads only the tail.
 */
export function chatSendStartPhase(
  events: readonly AgentChatEventEnvelope[] | undefined,
  start: { attemptId: string; baselineMarkKey: string | null },
): ChatSendStartPhase {
  const list = events ?? [];
  let newestMark: AgentChatEventEnvelope["event"] | null = null;
  let messageFound = false;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const envelope = list[index]!;
    const event = envelope.event;
    if (event.type === "user_message" && event.clientSendId === start.attemptId) {
      messageFound = true;
      break;
    }
    const key = turnMarkKey(envelope);
    if (!key) continue;
    if (start.baselineMarkKey && key === start.baselineMarkKey) break;
    newestMark ??= event;
  }
  if (newestMark) return newestMark.type === "status" && newestMark.turnStatus === "started" ? "running" : "ended";
  return messageFound ? "starting" : "awaiting";
}

/**
 * Whether an open send shows its chat as starting: its message is in the
 * transcript with no turn mark yet, or it is still on its way to the chat's
 * machine. A send the account's queue holds is on its way only while the
 * queue still lists it (`queueHoldsIt`).
 */
export function chatSendStartShowsStarting(
  start: { viaQueue?: true },
  phase: ChatSendStartPhase | null,
  queueHoldsIt: boolean,
): boolean {
  if (phase === "starting") return true;
  if (phase !== "awaiting") return false;
  return start.viaQueue ? queueHoldsIt : true;
}

/** A message the account's queue holds for a chat, as the send-start rules read it. */
export type ChatSendQueuedMessage = { messageId: string; state: string };

/**
 * Whether the composer shows its chat's turn as starting while no turn runs:
 * the account's queue holds messages for it while its computer wakes, the
 * turn this window's send started is held back by the resting rule, or this
 * window's open send is still on its way (`chatSendStartShowsStarting`). A
 * queued message that waits for a sign-in needs the person, so it never
 * reads as starting.
 */
export function composerSendStarting(args: {
  turnActive: boolean;
  hasSession: boolean;
  computerGone: boolean;
  queuedOpen: readonly ChatSendQueuedMessage[];
  awakeSendTurnHeldAsResting: boolean;
  start: { attemptId: string; viaQueue?: true } | null;
  phase: ChatSendStartPhase | null;
}): boolean {
  if (args.turnActive || !args.hasSession || args.computerGone) return false;
  const waitsForSignIn = (message: ChatSendQueuedMessage) => message.state === "waiting_for_sign_in";
  if (args.queuedOpen.length > 0 && !args.queuedOpen.some(waitsForSignIn)) return true;
  if (args.awakeSendTurnHeldAsResting) return true;
  const start = args.start;
  if (!start) return false;
  return chatSendStartShowsStarting(
    start,
    args.phase,
    args.queuedOpen.some((message) => message.messageId === start.attemptId && !waitsForSignIn(message)),
  );
}
