import { HOST_ONLY_CHAT_METADATA_KEYS } from "../../../shared/chatAutoResume";
import { steerReachedModel } from "../../../shared/chatTranscript";
import { parseSyntheticGithubPrId } from "../../../shared/types/prs";
import type { AgentChatEvent, AgentChatEventEnvelope, AgentChatEventMetadata } from "../../../shared/types/chat";

/**
 * Who a spawned child chat is currently working for.
 *
 * Wake vs quiet is decided by the child's persisted `spawnKind`, not by the
 * latest human message. A subagent reports by default. A peer never wakes its parent.
 * Taking over (demote to peer) is an explicit user action. A human message
 * while the child stays a subagent does not close the report channel — the
 * next wake names how many human messages landed in that turn so the parent
 * can read the transcript before following up.
 *
 * `isHumanChildMessage` counts those human messages. Parent dispatches,
 * scheduled wakes, relays, host continuations, and any agent-origin marker
 * are not human messages.
 *
 * Every host-authored marker is persisted host state. `spawnDispatch` is
 * stamped at the ADE RPC edge from the caller's bound session and the
 * target's persisted parent, with caller-supplied values deleted first, so a
 * child cannot manufacture ownership of itself.
 */
export const isHumanChildMessage = (
  event: Extract<AgentChatEvent, { type: "user_message" }>,
): boolean => {
  if (event.deliveryState === "queued") return false;
  const metadata: AgentChatEventMetadata | null | undefined = event.metadata;
  if (!metadata) return true;
  // A parent's dispatch, or the CTO's own message: the report goes back to
  // that parent, which must not read its own words as the user's.
  if (metadata.spawnDispatch || metadata.sentBy) return false;
  if (NON_DIRECTIVE_METADATA_KEYS.some((key) => metadata[key])) return false;
  if (metadata.kind === "continuity_recovery") return false;
  if (metadata.orchestrationOrigin) return false;
  return true;
};

export const countHumanChildMessagesForTurn = (
  history: readonly AgentChatEventEnvelope[],
  turnId: string,
): number => {
  let count = 0;
  // A steer's row is written once per lifecycle state (`accepted` then
  // `inline`, or `processed`); it is one message, counted on the row where the
  // model got it. Uses the same active turn ownership logic as reporting so
  // optimistic Codex human openings are counted without reassigning prior,
  // queued, or failed messages.
  const countedSteerIds = new Set<string>();
  for (const event of collectTurnUserMessages(history, turnId)) {
    if (!isHumanChildMessage(event)) continue;
    const steerId = event.steerId?.trim();
    if (steerId) {
      if (countedSteerIds.has(steerId)) continue;
      countedSteerIds.add(steerId);
    }
    count += 1;
  }
  return count;
};

export const isActiveTurnUserMessage = (
  event: Extract<AgentChatEvent, { type: "user_message" }>,
): boolean => {
  if (
    event.deliveryState === "queued"
    || event.deliveryState === "submitted"
    || event.deliveryState === "unconfirmed"
    || event.deliveryState === "failed"
    || event.deliveryState === "unprocessed"
  ) {
    return false;
  }
  const steerId = event.steerId?.trim();
  if (steerId && !steerReachedModel(event.deliveryState)) return false;
  return true;
};

export const isOpeningTurnUserMessage = (
  event: Extract<AgentChatEvent, { type: "user_message" }>,
): boolean => isActiveTurnUserMessage(event) && (!event.steerId?.trim() || event.deliveryState === "delivered");

const ownTurnEventId = (event: AgentChatEvent): string => {
  switch (event.type) {
    case "user_message":
    case "status":
    case "done":
    case "text":
    case "reasoning":
    case "tool_call":
    case "tool_result":
    case "error":
      return event.turnId?.trim() || "";
    default:
      return "";
  }
};

type AnalyzedTurnMessages = {
  messages: Array<{
    event: Extract<AgentChatEvent, { type: "user_message" }>;
    steered: boolean;
  }>;
  isFirstTurn: boolean;
};

const PENDING_OPTIMISTIC_TURN = "__pending_optimistic__";

/**
 * Active `user_message` events belonging to `turnId`, along with whether each
 * message steered an already-open turn and whether `turnId` is the child's
 * first active turn. Handles direct `user_message.turnId` (Claude/ACP),
 * id-less optimistic openings and queued openings (Codex), and delivered
 * id-less mid-turn Codex steers without reassigning prior, queued, or failed
 * messages or letting late earlier-turn receipts hijack the turn.
 */
const analyzeTurnUserMessages = (
  history: readonly AgentChatEventEnvelope[],
  turnId: string,
): AnalyzedTurnMessages => {
  const targetTurnId = turnId.trim();
  if (!targetTurnId) return { messages: [], isFirstTurn: false };
  const messages: AnalyzedTurnMessages["messages"] = [];
  const seenTurnIdsBefore = new Set<string>();
  let priorOtherTurn = false;
  let openTurnId: string | null = null;
  let openOptimisticTargetMatch = false;
  let targetFirstSeen = false;
  let isFirstTurn = true;
  let historyHasTargetTurnId: boolean | null = null;
  const hasOwnTargetTurnId = (): boolean => {
    if (historyHasTargetTurnId !== null) return historyHasTargetTurnId;
    historyHasTargetTurnId = history.some((envelope) => {
      if (envelope.provenance?.targetKind === "codex_subagent") return false;
      return ownTurnEventId(envelope.event) === targetTurnId;
    });
    return historyHasTargetTurnId;
  };
  const noteTargetSeen = () => {
    if (targetFirstSeen) return;
    targetFirstSeen = true;
    isFirstTurn = !priorOtherTurn;
  };

  for (let index = 0; index < history.length; index += 1) {
    const envelope = history[index];
    if (envelope.provenance?.targetKind === "codex_subagent") continue;
    const event = envelope.event;
    const envelopeTurnId = ownTurnEventId(event);
    if (event?.type === "user_message" && isActiveTurnUserMessage(event)) {
      const messageTurnId = event.turnId?.trim();
      const hasSteerId = Boolean(event.steerId?.trim());
      const explicitQueuedOpening = event.codexQueuedOpening === true;
      if (messageTurnId) {
        const isOpening = !hasSteerId || explicitQueuedOpening
          || (event.deliveryState === "delivered" && openTurnId !== messageTurnId);
        if (messageTurnId === targetTurnId) {
          noteTargetSeen();
          messages.push({ event, steered: !isOpening });
        } else {
          priorOtherTurn = true;
        }
        if (isOpening) {
          openTurnId = messageTurnId;
          openOptimisticTargetMatch = false;
        }
      } else {
        // An id-less active `user_message` carrying a `steerId` (other than an
        // explicit queued opening) while a turn is already open is a mid-turn
        // steer (e.g. a delivered id-less Codex steer), not a new turn boundary.
        const isMidTurnSteer = hasSteerId && !explicitQueuedOpening && openTurnId !== null;
        if (isMidTurnSteer) {
          if (openTurnId === targetTurnId || (openTurnId === PENDING_OPTIMISTIC_TURN && openOptimisticTargetMatch)) {
            noteTargetSeen();
            messages.push({ event, steered: true });
          }
        } else if (isOpeningTurnUserMessage(event)) {
          let resolvedId: string | null = null;
          let boundaryReached = false;
          for (let next = index + 1; next < history.length; next += 1) {
            const nextEnvelope = history[next];
            if (nextEnvelope.provenance?.targetKind === "codex_subagent") continue;
            const nextEvent = nextEnvelope.event;
            const nextTurnId = ownTurnEventId(nextEvent);
            // A late event or receipt belonging to a turn that already existed
            // before this optimistic opening cannot own or close the new turn.
            if (nextTurnId && seenTurnIdsBefore.has(nextTurnId)) continue;
            if (nextEvent.type === "user_message") {
              if (
                isActiveTurnUserMessage(nextEvent)
                && (!nextEvent.steerId?.trim() || nextEvent.codexQueuedOpening === true)
              ) {
                boundaryReached = true;
                break;
              }
              continue;
            }
            if (nextTurnId) {
              resolvedId = nextTurnId;
              break;
            }
            if (nextEvent.type === "done") {
              boundaryReached = true;
              break;
            }
          }
          const matchesTarget = resolvedId
            ? resolvedId === targetTurnId
            : !boundaryReached && !hasOwnTargetTurnId();
          if (matchesTarget) {
            noteTargetSeen();
            messages.push({ event, steered: false });
          } else if (resolvedId || boundaryReached) {
            priorOtherTurn = true;
          }
          openTurnId = resolvedId ?? PENDING_OPTIMISTIC_TURN;
          openOptimisticTargetMatch = matchesTarget;
        }
      }
    } else if (
      event.type === "done"
      || (event.type === "status" && (event.turnStatus === "interrupted" || event.turnStatus === "failed"))
    ) {
      if (envelopeTurnId && envelopeTurnId !== targetTurnId) {
        priorOtherTurn = true;
      } else if (!envelopeTurnId && openTurnId === PENDING_OPTIMISTIC_TURN && !openOptimisticTargetMatch) {
        priorOtherTurn = true;
      }
      if (!envelopeTurnId || openTurnId === envelopeTurnId || openTurnId === PENDING_OPTIMISTIC_TURN) {
        openTurnId = null;
        openOptimisticTargetMatch = false;
      }
    } else if (envelopeTurnId && !seenTurnIdsBefore.has(envelopeTurnId)) {
      if (envelopeTurnId !== targetTurnId) priorOtherTurn = true;
      if (openTurnId === null || openTurnId === PENDING_OPTIMISTIC_TURN) {
        openTurnId = envelopeTurnId;
        openOptimisticTargetMatch = envelopeTurnId === targetTurnId;
      }
    }
    if (envelopeTurnId) seenTurnIdsBefore.add(envelopeTurnId);
  }
  return { messages, isFirstTurn: targetFirstSeen ? isFirstTurn : false };
};

const collectTurnUserMessages = (
  history: readonly AgentChatEventEnvelope[],
  turnId: string,
): Array<Extract<AgentChatEvent, { type: "user_message" }>> =>
  analyzeTurnUserMessages(history, turnId).messages.map((entry) => entry.event);

/**
 * True when `turnId` was opened (or steered) by a PR Watch / Ship wake whose
 * structured metadata reported `checksPassed: true`.
 */
export const turnHasChecksPassedPrWatchWake = (
  history: readonly AgentChatEventEnvelope[],
  turnId: string,
): boolean =>
  collectTurnUserMessages(history, turnId).some(
    (event) => event.metadata?.prWatchWake?.checksPassed === true,
  );

/**
 * Identity of one active PR watch row on a child chat, used to distinguish
 * genuinely newly armed watches from incidental metadata changes (such as a
 * synthetic `gh:` watch being carried over onto a local PR row in the same
 * repository with the same `startedAt` and `githubPrNumber`, or a mode switch)
 * and to verify that the specific watch behind a routine `remarks`-only wake
 * is still armed.
 */
export type ActivePrWatchIdentity = {
  watchId?: string;
  prId?: string;
  githubPrNumber?: number | null;
  repoOwner?: string | null;
  repoName?: string | null;
  /** True only for legacy summary-only mocks without `watches[]` or repo coordinates. */
  legacyNumberOnly?: true;
  startedAt: string;
};

/**
 * Snapshot of DAEX-guaranteed continuations armed on a child chat (PR watches,
 * active terminal watches, and scheduled future one-shot wakeups). Passive
 * monitors and unguarded background shells are deliberately excluded because
 * they do not guarantee a follow-up turn.
 */
export type ReportContinuationSnapshot = {
  prWatchToken: string | null;
  prWatches: readonly ActivePrWatchIdentity[];
  wakeups: ReadonlySet<string>;
  terminalWatches?: ReadonlySet<string>;
};

const normalizedRepoKey = (
  repoOwner: string | null | undefined,
  repoName: string | null | undefined,
  prId?: string | null,
): string | null => {
  const owner = repoOwner?.trim();
  const name = repoName?.trim();
  if (owner && name) return `${owner.toLowerCase()}/${name.toLowerCase()}`;
  if (prId) {
    const parsed = parseSyntheticGithubPrId(prId);
    if (parsed) return `${parsed.repoOwner.toLowerCase()}/${parsed.repoName.toLowerCase()}`;
  }
  return null;
};

const wakeRepoKey = (
  wake: NonNullable<AgentChatEventMetadata["prWatchWake"]>,
): string | null => {
  const nav = wake.card?.navTarget;
  const navOwner = nav && nav.kind === "pr" ? nav.repoOwner : null;
  const navName = nav && nav.kind === "pr" ? nav.repoName : null;
  return normalizedRepoKey(wake.repoOwner ?? navOwner, wake.repoName ?? navName, wake.prId);
};

const samePrByNumberAndRepo = (
  aNumber: number | null | undefined,
  aRepoKey: string | null,
  bNumber: number | null | undefined,
  bRepoKey: string | null,
): boolean =>
  aNumber != null
  && bNumber != null
  && aNumber === bNumber
  && aRepoKey !== null
  && bRepoKey !== null
  && aRepoKey === bRepoKey;

const isSameActivePrWatchInstance = (
  startWatch: ActivePrWatchIdentity,
  endWatch: ActivePrWatchIdentity,
): boolean => {
  if (startWatch.startedAt !== endWatch.startedAt) return false;
  if (startWatch.watchId && endWatch.watchId && startWatch.watchId === endWatch.watchId) return true;
  if (startWatch.prId && endWatch.prId && startWatch.prId === endWatch.prId) return true;
  return samePrByNumberAndRepo(
    startWatch.githubPrNumber,
    normalizedRepoKey(startWatch.repoOwner, startWatch.repoName, startWatch.prId),
    endWatch.githubPrNumber,
    normalizedRepoKey(endWatch.repoOwner, endWatch.repoName, endWatch.prId),
  );
};

/**
 * True when a turn newly armed a PR watch (brand-new or restarted with a new
 * `startedAt`) or newly scheduled a future one-shot wakeup that did not exist
 * when the turn opened. Incidental metadata changes (e.g. `gh:` -> local PR
 * row `carry` preserving `startedAt`, repository, and `githubPrNumber`, or
 * mode switches) do not count as newly armed. Fails closed (returns false)
 * when `atStart` is unknown.
 */
export const didTurnArmNewContinuation = (
  atStart: ReportContinuationSnapshot | null | undefined,
  atEnd: ReportContinuationSnapshot,
): boolean => {
  if (!atStart) return false;
  for (const endWatch of atEnd.prWatches) {
    if (!atStart.prWatches.some((startWatch) => isSameActivePrWatchInstance(startWatch, endWatch))) {
      return true;
    }
  }
  for (const token of atEnd.wakeups) {
    if (!atStart.wakeups.has(token)) return true;
  }
  if (atEnd.terminalWatches) {
    for (const token of atEnd.terminalWatches) {
      if (!atStart.terminalWatches?.has(token)) return true;
    }
  }
  return false;
};

/**
 * Only strictly `remarks`-only PR watch wakes where the watch did not stop
 * count as routine progress under `on_milestone`. `checks_passed`,
 * `checks_failed`, `conflicting`, mixed changes, any stopped watch
 * (`stopReason`, including `"exhausted"`, `"merged"`, `"closed"`,
 * `"unreadable"`), and unknown/absent `changeKinds` all wake the Lead by
 * default because PR Watch may never fire again if the child finishes without
 * pushing a fix or re-arming.
 */
const isRoutinePrWatchWake = (
  wake: NonNullable<AgentChatEventMetadata["prWatchWake"]>,
): boolean =>
  wake.checksPassed !== true
  && !wake.stopReason
  && Array.isArray(wake.changeKinds)
  && wake.changeKinds.length > 0
  && wake.changeKinds.every((kind) => kind === "remarks");

const isSpecificPrWatchActive = (
  wake: NonNullable<AgentChatEventMetadata["prWatchWake"]>,
  endWatches: readonly ActivePrWatchIdentity[],
): boolean => {
  const targetRepoKey = wakeRepoKey(wake);
  return endWatches.some((watch) =>
    (Boolean(watch.watchId) && watch.watchId === wake.watchId)
    || (Boolean(watch.prId) && watch.prId === wake.prId)
    || samePrByNumberAndRepo(
      watch.githubPrNumber,
      normalizedRepoKey(watch.repoOwner, watch.repoName, watch.prId),
      wake.githubPrNumber,
      targetRepoKey,
    )
    || (watch.legacyNumberOnly === true && targetRepoKey === null && watch.githubPrNumber != null && watch.githubPrNumber === wake.githubPrNumber),
  );
};

const isParentDirectMessage = (
  event: Extract<AgentChatEvent, { type: "user_message" }>,
): boolean => Boolean(event.metadata?.spawnDispatch || event.metadata?.sentBy);

/**
 * True when `turnId` was driven solely by child-completion wake(s) with no
 * human message, parent follow-up/steer, PR watch wake, timer/terminal wake,
 * or agent relay. Used to keep a nested Lead's explicit `no-reply` quiet while
 * more of its real crew is still actively running.
 */
export const isChildCompletionOnlyTurn = (
  history: readonly AgentChatEventEnvelope[],
  turnId: string,
): boolean => {
  const analyzed = analyzeTurnUserMessages(history, turnId);
  return analyzed.messages.length > 0
    && analyzed.messages.every(({ event }) =>
      !isHumanChildMessage(event)
      && !isParentDirectMessage(event)
      && !event.metadata?.prWatchWake
      && !event.metadata?.scheduledWake
      && !event.metadata?.terminalWatchWake
      && !event.metadata?.agentRelay
      && Boolean(event.metadata?.spawnCompletion),
    );
};

/**
 * Decides whether a completed subagent turn qualifies as routine intermediate
 * progress for an `on_milestone` Lead, using only structured host provenance:
 * - Unknown/missing `continuationsAtStart` (e.g. lost snapshot across restart)
 *   or an unidentified turn with no matched trigger never silences a report.
 * - Never auto-quiets turns containing a human message.
 * - Never auto-quiets non-`remarks` or stopped PR watch wakes (including
 *   `stopReason: "exhausted"`, `checks_failed`, `conflicting`, `checks_passed`,
 *   mixed changes, or unknown `changeKinds`), even if the turn schedules
 *   something else.
 * - Auto-quiets a turn that newly armed a PR watch or future wakeup timer only
 *   when the turn was the child's initial unsteered delegation or a pure
 *   continuation wake (routine `remarks`, `scheduledWake`, or
 *   `hostContinuation`) — never a later direct parent follow-up, a parent
 *   steer (including delivered id-less Codex steers), or a mixed turn.
 * - Auto-quiets a turn driven solely by `remarks`-only PR watch wake(s) only
 *   while THAT specific watch remains active (never inferred from another
 *   watch or another repository's identical PR number).
 */
export const isRoutineLeadMilestoneTurn = (args: {
  history: readonly AgentChatEventEnvelope[];
  turnId: string;
  continuationsAtStart: ReportContinuationSnapshot | null | undefined;
  continuationsAtEnd: ReportContinuationSnapshot;
}): boolean => {
  if (!args.continuationsAtStart) return false;
  const analyzed = analyzeTurnUserMessages(args.history, args.turnId);
  if (analyzed.messages.length === 0) return false;
  if (analyzed.messages.some(({ event }) => isHumanChildMessage(event))) return false;
  const initialDelegationOnly = analyzed.isFirstTurn
    && analyzed.messages.length === 1
    && !analyzed.messages[0]!.steered
    && isParentDirectMessage(analyzed.messages[0]!.event);
  return isRoutineLeadMilestoneProgress(
    initialDelegationOnly, analyzed.messages.map(({ event }) => event.metadata),
    args.continuationsAtStart, args.continuationsAtEnd,
  );
};

/** Shared after each host has ruled out human input and mixed turns. */
export function isRoutineLeadMilestoneProgress(
  initialDelegationOnly: boolean,
  messages: readonly (AgentChatEventMetadata | null | undefined)[],
  start: ReportContinuationSnapshot,
  end: ReportContinuationSnapshot,
): boolean {
  if (messages.some((m) => m?.prWatchWake && !isRoutinePrWatchWake(m.prWatchWake))) return false;
  const onlyWakes = messages.length > 0 && messages.every((m) => m?.prWatchWake || m?.scheduledWake || m?.hostContinuation);
  if ((initialDelegationOnly || onlyWakes) && didTurnArmNewContinuation(start, end)) return true;
  return onlyWakes && messages.every((m) => m?.prWatchWake && isSpecificPrWatchActive(m.prWatchWake, end.prWatches));
}

export const formatHumanChildMessageAnnotation = (count: number): string | null => {
  if (count <= 0) return null;
  if (count === 1) return "The user also sent 1 message to this chat.";
  return `The user also sent ${count} messages to this chat.`;
};

/**
 * The line a subagent's report carries while its own `ade chat ask` is still
 * up. The parent often answers that question itself; without this it never
 * learns the hand is raised, and the row keeps saying "Needs you" (holding its
 * lane out of Work's Focus fold) until the person opens the subagent.
 */
export const formatChildRaisedHandAnnotation = (child: {
  sessionId: string;
  attentionRequestedAt?: string | null;
  attentionSource?: string | null;
  attentionMessage?: string | null;
}): string | null => {
  if (!child.attentionRequestedAt || child.attentionSource !== "agent_explicit") return null;
  const question = child.attentionMessage?.replace(/\s+/g, " ").trim();
  return `It raised its hand to the user${question ? ` ("${question.slice(0, 200)}")` : ""}.`
    + ` If you answer or resolve that yourself, lower it: ade chat ask --clear --session ${child.sessionId}`;
};

/** Host-authored markers that are not human messages. Shared with the
 * untrusted-caller strip below. */
const NON_DIRECTIVE_METADATA_KEYS = [
  "scheduledWake",
  "queuedWake",
  "spawnCompletion",
  "agentRelay",
  "hostContinuation",
  "prWatchWake",
  // An automation run's prompt: the rule wrote it, not a person. Stamped by
  // the automation service; a forged one would fold a person's message out of
  // sight, so it is stripped from callers with the rest.
  "automationRun",
  "terminalWatchWake",
  // The person's answer to the chat's own card, sent as a message because
  // nothing waited on the card any more: an answer, not a new instruction, as
  // a live card's answer is. Stamped in-process; a caller asserting one would
  // hide its own words from the person.
  "pendingInputAnswer",
] as const;

/**
 * Provenance ADE authors itself and never accepts from a caller. Untrusted
 * entry points (the ADE RPC edge, the automation action bridge) delete these
 * before the message reaches the chat service, so mission ownership is always
 * derived from what the host observed rather than what a caller asserted.
 */
export const HOST_AUTHORED_MESSAGE_PROVENANCE_KEYS = [
  "spawnDispatch",
  // Written in-process only, never accepted from a chat caller. Any
  // agent-origin marker is excluded from the human-message
  // count above.
  "orchestrationOrigin",
  // Stamped by `session.moveOnBoard` from the column the row was actually in
  // and the one it was dropped on. A caller-supplied `boardMove` would let a
  // rule (or an agent) forge "the user moved this card", which the renderer
  // renders as a user act and which clears the attention markers.
  "boardMove",
  // The CTO's mid-task wrapper and resend markers: the host sets them on a
  // person's message; a caller asserting one would mislabel its own words.
  "ctoMidTask",
  "ctoResend",
  // The host's mark on a wake that leaves a question open (`messageSession`).
  "leavesQuestionsOpen",
  // A scout's answer in the chat that asked it: stamped in-process when the
  // relay delivers it (`botAskRelay`). A caller asserting one would draw its
  // own words with a scout's name and look, as that scout's reply.
  "botReply",
  // A text the person sent their scout from Messages: stamped in-process by
  // `botTexting`. A caller asserting one would pass its own words off as theirs.
  "phoneText",
  ...NON_DIRECTIVE_METADATA_KEYS,
  // Host-only dispatch markers are host-authored provenance too, and they are
  // the load-bearing kind: each one exempts its message from the auto-resume
  // cancel sweep, so a caller that could assert one would leave a chat's
  // resume armed through real activity and have it fire unattended later.
  // Spread rather than listed, so this set can never drift from the one the
  // dispatch commit points honour. `scheduledWake` appears in both lists; the
  // strip is a delete loop, so the overlap costs nothing.
  ...HOST_ONLY_CHAT_METADATA_KEYS,
] as const;

export const stripHostAuthoredMessageProvenance = (metadata: Record<string, unknown>): void => {
  for (const key of HOST_AUTHORED_MESSAGE_PROVENANCE_KEYS) delete metadata[key];
  // `sentBy` is the CTO's own label (`ctoSentByMetadata`), which its tools
  // send through these entry points, so kind "cto" stays. Kinds "bot" and
  // "chat" mark a scout's ask or answer and are stamped in-process only
  // (`acceptBotAsk`, the relay's delivery): a caller asserting one would pass
  // its words off as another scout's or chat's question.
  const sentBy = metadata.sentBy;
  if (sentBy !== undefined && !(sentBy && typeof sentBy === "object" && (sentBy as { kind?: unknown }).kind === "cto")) {
    delete metadata.sentBy;
  }
};

export { messageClearsAttentionMarkers } from "../../../shared/chatMessageAuthorship";

/**
 * The child turn a `spawn_completion_delivery_failed` notice was written for,
 * trimmed; `undefined` for any other event or a notice without one.
 */
export const spawnDeliveryFailedChildTurnId = (event: AgentChatEvent): string | undefined => {
  if (event.type !== "system_notice" || event.status !== "spawn_completion_delivery_failed") return undefined;
  const detail = typeof event.detail === "object" ? event.detail : undefined;
  return detail?.spawnCompletionDeliveryFailure?.childTurnId?.trim() || undefined;
};

/**
 * The child turn a spawn-ended report is filed under when the end event
 * carried no turn id (a delete, or a done event that lost its id), or `null`
 * when there is nothing left to report.
 *
 * The id is the report's dedupe key, so it anchors on the child's latest real
 * turn. Recent conversation entries are not enough on their own: Codex emits
 * the user message before the server assigns a turn id, so a child that never
 * streamed text has no turn id there. The lifecycle events (`status` /
 * `done`) do.
 *
 * A done event without an id (`source: "done"`) is itself the report, so it
 * never skips: it takes the latest own turn that started and has no done yet,
 * or `fallbackId` (the caller passes this done event's own sequence) when
 * there is none. Picking an earlier finished turn would dedupe the new
 * completion away. The rules below are for a delete (`source: "delete"`).
 *
 * - Idle, and the latest turn has a done event: that done path already
 *   reported it, so skip. The parent's transcript cannot be the only guard —
 *   compaction, the transcript cap, or a restart can lose the earlier report,
 *   and the parent would hear "Stopped before finishing" for an old turn. The
 *   exception is a turn whose delivery failed (the child carries a
 *   `spawn_completion_delivery_failed` notice for it): that report still
 *   lands.
 * - Mid-turn after a reported turn: that turn's id would dedupe this report
 *   away, so it takes the live turn's id, or `fallbackId` when it has none.
 * - No turn ever got an id: no done event could have reported it, so
 *   `fallbackId` cannot double-report, and the parent still hears once that a
 *   child it is waiting on was stopped before its first turn.
 */
export const resolveSpawnEndedTurnId = (args: {
  history: readonly AgentChatEventEnvelope[];
  childMidTurn: boolean;
  liveTurnId: string | null | undefined;
  recentEntryTurnId: string | null | undefined;
  fallbackId: string;
  source: "done" | "delete";
}): string | null => {
  let latestLifecycleTurnId: string | null = null;
  const startedTurnIds: string[] = [];
  const doneTurnIds = new Set<string>();
  const deliveryFailedTurnIds = new Set<string>();
  for (const envelope of args.history) {
    const event = envelope.event;
    if (event.type === "system_notice" && event.status === "spawn_completion_delivery_failed") {
      const failedTurnId = spawnDeliveryFailedChildTurnId(event);
      if (failedTurnId) deliveryFailedTurnIds.add(failedTurnId);
      continue;
    }
    // A Codex subagent thread's lifecycle is not the child chat's own.
    if (envelope.provenance?.targetKind === "codex_subagent") continue;
    if (event.type !== "status" && event.type !== "done") continue;
    const lifecycleTurnId = event.turnId?.trim();
    if (!lifecycleTurnId) continue;
    latestLifecycleTurnId = lifecycleTurnId;
    // A restart's end for a turn that waits on the person reported nothing
    // (`waitedOnPerson`), so a delete still owes its parent that report.
    if (event.type === "done") {
      if (event.waitedOnPerson !== true) doneTurnIds.add(lifecycleTurnId);
    } else if (event.turnStatus === "started") {
      startedTurnIds.push(lifecycleTurnId);
    }
  }
  // A done with no id ends the newest turn only. An older turn that still looks
  // open may have ended through an idless done that was already reported.
  if (args.source === "done") {
    const newestTurnId = startedTurnIds.at(-1);
    return newestTurnId && newestTurnId === latestLifecycleTurnId && !doneTurnIds.has(newestTurnId)
      ? newestTurnId
      : args.fallbackId;
  }
  const liveTurnId = args.liveTurnId?.trim();
  if (!latestLifecycleTurnId || !doneTurnIds.has(latestLifecycleTurnId)) {
    return liveTurnId || latestLifecycleTurnId || args.recentEntryTurnId?.trim() || args.fallbackId;
  }
  if (args.childMidTurn) return liveTurnId || args.fallbackId;
  if (deliveryFailedTurnIds.has(latestLifecycleTurnId)) return latestLifecycleTurnId;
  return null;
};
