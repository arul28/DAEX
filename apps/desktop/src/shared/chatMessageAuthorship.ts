import type { AgentChatEventMetadata } from "./types/chat";

/**
 * Metadata that marks a message as one the HOST wrote on the agent's behalf,
 * rather than one a person sent.
 *
 * Only a person engaging with a chat may clear its lifecycle markers (the
 * settle / attention / turn-failure columns). A host-authored delivery must
 * not: a subagent reporting in (`spawnCompletion`), a continuation or repair
 * prompt ADE composed itself (`hostContinuation`), or a durable scheduler
 * firing (`scheduledWake`) would otherwise wipe a real "Needs you" the user
 * has not seen — the child's report masks the parent's raised hand, and the
 * row goes quiet with a question still open. A message another bound agent
 * sent (`agentRelay`: a grandchild reporting in, a sibling) is the same case:
 * an agent wrote it, so it is not the user answering.
 */
const HOST_AUTHORED_NON_USER_ACTIVITY_KEYS = [
  "scheduledWake",
  "queuedWake",
  "spawnCompletion",
  "hostContinuation",
  "agentRelay",
  // PR Watch telling the agent about its PR: the watch wrote it, not the user.
  "prWatchWake",
  // An automation run's prompt.
  "automationRun",
  // A terminal watch relaying new output: the watch wrote it, not the user.
  "terminalWatchWake",
] as const;

/**
 * Whether delivering this message counts as the user engaging with the chat,
 * and so may clear the attention/settle markers.
 *
 * A board move is host-authored in provenance (ADE writes the text, and
 * `stripHostAuthoredMessageProvenance` refuses the marker from a caller) but
 * it is a human ACT: the user dragged the card. So it clears — except a move
 * INTO Needs you, whose entire point is the attention write it would
 * otherwise erase in the same breath.
 */
export const messageClearsAttentionMarkers = (
  metadata: AgentChatEventMetadata | null | undefined,
): boolean => {
  if (!metadata) return true;
  // A board move into Needs you is the user parking the chat for their input,
  // so it must not count as agent activity. Every other target does.
  if (metadata.boardMove) return metadata.boardMove.to !== "needs_you";
  // A scout's or a chat's ask (or a scout's answer) is another agent's words:
  // it must not lower the hand a scout raised to the person.
  if (metadata.sentBy?.kind === "bot" || metadata.sentBy?.kind === "chat") return false;
  return !HOST_AUTHORED_NON_USER_ACTIVITY_KEYS.some((key) => metadata[key]);
};

/**
 * Whether a user_message came from the person. Host-authored deliveries (a
 * scheduled wake, a subagent's report, another agent's relay, a continuation
 * ADE wrote, a PR Watch wake, a usage-limit resume, a parent's dispatch, a
 * CTO's message) are not new instructions, so they must not cancel a queued
 * move. A message an app sent through DAEX MCP (`remoteMcp`) is the person's.
 */
export function isPersonAuthoredUserMessage(metadata: AgentChatEventMetadata | null | undefined): boolean {
  if (!metadata) return true;
  if (metadata.usageLimitResume || metadata.spawnDispatch || metadata.orchestrationOrigin || metadata.sentBy) return false;
  return messageClearsAttentionMarkers(metadata);
}

/**
 * Whether the person typed this message in this chat. `isPersonAuthoredUserMessage`
 * already refuses every host-written or agent-sent marker (a routine or
 * webhook's `automationRun`, a wake's `scheduledWake`, a child's
 * `spawnCompletion`, `agentRelay`, `hostContinuation`, a PR or terminal watch,
 * a usage-limit resume, `orchestrationOrigin`, `spawnDispatch`, and any
 * `sentBy`: the CTO's, another scout's or a chat's ask). On top of that: not
 * a lane-share guest's, not an outside app's through DAEX MCP (`remoteMcp`),
 * not a recovery prompt, and not a card's answer sent as a message
 * (`pendingInputAnswer`): the turn it starts goes on with the card's work.
 */
export function isPersonTypedMessage(metadata: AgentChatEventMetadata | null | undefined): boolean {
  return isPersonAuthoredUserMessage(metadata)
    && !metadata?.pendingInputAnswer
    && !metadata?.laneShareGuestSend
    && metadata?.author?.kind !== "guest"
    && !metadata?.remoteMcp
    && metadata?.kind !== "continuity_recovery";
}

/**
 * Whether the person wrote something new here: typed, and neither a card they
 * moved on the board nor an earlier message that DAEX sent again to a fresh
 * thread (`ctoResend`).
 */
export function isNewWritingOfPerson(metadata: AgentChatEventMetadata | null | undefined): boolean {
  return isPersonTypedMessage(metadata) && !metadata?.boardMove && !metadata?.ctoResend;
}

/** Whether a user_message moves the chat past the questions still open: the person's own, not one a wake brought. */
export function messageMovesPastOpenQuestions(metadata: AgentChatEventMetadata | null | undefined): boolean {
  return metadata?.leavesQuestionsOpen !== true && isPersonAuthoredUserMessage(metadata);
}
