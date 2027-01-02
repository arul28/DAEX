import type {
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatSessionSummary,
  ChatLaunchSnapshot,
  TerminalSessionSummary,
} from "../../../../shared/types";
import { LAUNCH_DELIVERY_ERROR_METADATA_KEY, LAUNCH_MESSAGE_LOST_SENTENCE } from "../../../../shared/chatUserMessageStatus";
import type { AdeCardPayload } from "../../../../shared/adeCard";
import { isLaunchProfile, LAUNCH_PROFILE_TOOL_TYPE } from "../../../../shared/cliLaunch";
import { getModelById, resolveProviderGroupForModel } from "../../../../shared/modelRegistry";
import { buildLaneSetupCard, isChatLaunchPending, laneSetupCardId } from "../../../../shared/chatLaunch";
import { transcriptLatestTurnIsTerminal } from "../chatTurnState";
import { chatToolTypeForProvider } from "../../../lib/sessions";
import {
  chatLaunchAwaitsHostRow,
  getChatLaunchLocalRecord,
  type ChatLaunchRowSource,
} from "../../../state/chatLaunchStore";
import { cloudLaunchPromptAttachments } from "./cloudLaunchAttachmentSources";

/**
 * Stand-ins a pending chat launch renders before the host has created the
 * chat. They are shaped exactly like the real thing — the Work roster row has
 * the chat's reserved session id, and the thread events are the same
 * `user_message` + `ade_card lane_setup` the host writes to the transcript —
 * so when the real rows arrive they replace these in place, with no swap.
 */

function launchProvider(snapshot: ChatLaunchSnapshot): string | null {
  const local = getChatLaunchLocalRecord(snapshot.launchId);
  if (local?.args.provider) return local.args.provider;
  const descriptor = snapshot.modelId ? getModelById(snapshot.modelId) : undefined;
  return descriptor ? resolveProviderGroupForModel(descriptor) : null;
}

/** The CLI a launch runs. A launch from another window says it only in its sign-in step or its model. */
function cliLaunchProvider(snapshot: ChatLaunchSnapshot): string | null {
  const cloud = snapshot.cloud;
  return getChatLaunchLocalRecord(snapshot.launchId)?.cli?.profile
    ?? cloud?.retainedCliSignIn?.provider ?? cloud?.signIn?.provider ?? cloud?.cliSignInProvider ?? cloud?.signedInProvider
    ?? launchProvider(snapshot);
}

/**
 * The Work row of a launch. A chat reserves its session id at the send. A CLI
 * has none until its terminal starts, and the brain then gives the session the
 * launch's own id, so the row, its tab and the live terminal are one.
 */
export function chatLaunchRowId(snapshot: Pick<ChatLaunchSnapshot, "launchId" | "sessionId">): string {
  return snapshot.sessionId ?? snapshot.launchId;
}

/**
 * A launch whose chat or CLI should be listed in Work even though the host may
 * not have reported it yet: only until the session exists, or while the launch
 * still owns it (see `isChatLaunchPending`). After that the host's own row is
 * the session — a stand-in would outlive one that was since deleted or archived.
 */
export function shouldListChatLaunchRow(snapshot: ChatLaunchSnapshot): boolean {
  return (snapshot.kind === "cli" || (snapshot.kind === "chat" && Boolean(snapshot.sessionId)))
    && snapshot.phase !== "cancelled"
    && (!snapshot.sessionCreated || isChatLaunchPending(snapshot));
}

/**
 * A CLI row with no terminal yet: its launch is still setting up, or the
 * terminal just started and its host has not listed it. The view shows the
 * launch's setup there instead of an ended terminal.
 */
export function isCliLaunchStandIn(
  session: Pick<TerminalSessionSummary, "id" | "ptyId" | "transcriptPath">,
  launch: ChatLaunchSnapshot | null | undefined,
): launch is ChatLaunchSnapshot {
  return launch?.kind === "cli" && launch.phase !== "cancelled" && chatLaunchRowId(launch) === session.id
    && !session.ptyId && !session.transcriptPath;
}

/**
 * A project tab's own launches: the active binding's, plus those pinned to the
 * same project on another machine (`sameProjectBindingKeys`). The store holds
 * every open project's launches, so a tab that shows or writes one asks this.
 */
export function selectProjectChatLaunches(
  sources: readonly ChatLaunchRowSource[],
  activeBindingKey: string,
  sameProjectBindingKeys: ReadonlySet<string>,
): ChatLaunchRowSource[] {
  return sources.filter((source) => source.bindingKey === activeBindingKey || sameProjectBindingKeys.has(source.bindingKey));
}

/**
 * The project's launches (`selectProjectChatLaunches`) that the Work roster lists.
 *
 * A started chat stays listed while its bridge is open (`chatLaunchAwaitsHostRow`).
 * The agent is up, but the chat's machine has not listed the chat yet: the active
 * roster refresh and a pinned machine's next slice read both lag the start.
 * Dropping the stand-in in that gap hands the open tab to the first old chat
 * (`WorkViewArea` falls back to `visibleSessions[0]`). The bridge ends on the reads
 * (`noteChatLaunchSourceRead`), on the roster listing the chat, or on its deletion,
 * and never resumes once ended: a chat deleted or archived after that must not
 * reappear as a running row. No clock ends it.
 */
export function selectRosterChatLaunches(
  sources: readonly ChatLaunchRowSource[],
  activeBindingKey: string,
  sameProjectBindingKeys: ReadonlySet<string>,
): ChatLaunchRowSource[] {
  return selectProjectChatLaunches(sources, activeBindingKey, sameProjectBindingKeys)
    .filter((source) => !source.hidden && (shouldListChatLaunchRow(source.snapshot) || chatLaunchAwaitsHostRow(source)));
}

/**
 * Session ids owned by a live launch on this project — listed or not.
 *
 * A launch row can outlive its listing (see `chatLaunchAwaitsHostRow`) while
 * the host's own row for it lands only on the next roster read. Work keeps these
 * ids valid across that gap so an open tab is not dropped (and the active chat
 * moved) in the hand-off.
 */
export function selectKnownLaunchSessionIds(
  sources: readonly ChatLaunchRowSource[],
  activeBindingKey: string,
  sameProjectBindingKeys: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const { snapshot, hidden } of selectProjectChatLaunches(sources, activeBindingKey, sameProjectBindingKeys)) {
    if (snapshot.kind === "lane" || snapshot.phase === "cancelled" || hidden) continue;
    ids.add(chatLaunchRowId(snapshot));
    // An older computer names the CLI itself: its tab keeps the launch's id until `loadStartedCli` moves it.
    if (snapshot.kind === "cli") ids.add(snapshot.launchId);
  }
  return ids;
}

export function buildChatLaunchSessionRow(
  snapshot: ChatLaunchSnapshot,
  pendingWorkGroup?: ChatLaunchRowSource["pendingWorkGroup"],
): TerminalSessionSummary {
  const cliProvider = snapshot.kind === "cli" ? cliLaunchProvider(snapshot) : null;
  const toolType = snapshot.kind === "cli"
    ? LAUNCH_PROFILE_TOOL_TYPE[isLaunchProfile(cliProvider) ? cliProvider : "claude"]
    : chatToolTypeForProvider(launchProvider(snapshot));
  const title = snapshot.title?.trim() || snapshot.prompt.displayText?.trim() || snapshot.prompt.text.trim() || "New chat";
  const effectiveWorkGroup = pendingWorkGroup ? pendingWorkGroup.workGroup : snapshot.workGroup;
  const failed = snapshot.phase === "failed";
  const parentId = snapshot.orchestrationParentSessionId?.trim() || null;
  const subject = snapshot.kind === "cli" ? "session" : "chat";
  // A CLI that waits at its own sign-in asks for the person, and so does its row before the terminal starts.
  const asks = (!parentId && snapshot.kind !== "cli") || failed ? null
    : snapshot.cloud?.signIn ? `Setup waits for a sign-in. Open the ${subject} to finish it.`
    : snapshot.cloud?.approvalUrl ? `Setup waits for your approval. Open the ${subject} to approve it.`
    : null;
  return {
    id: chatLaunchRowId(snapshot),
    laneId: snapshot.laneId,
    laneName: snapshot.laneName,
    ptyId: null,
    tracked: true,
    pinned: false,
    manuallyNamed: false,
    goal: snapshot.prompt.text || null,
    toolType,
    title,
    status: failed ? "failed" : "running",
    startedAt: snapshot.startedAt,
    endedAt: null,
    archivedAt: null,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    lastActivityAt: snapshot.updatedAt,
    summary: null,
    runtimeState: failed ? "exited" : "running",
    resumeCommand: null,
    resumeMetadata: null,
    chatSessionId: null,
    ...(snapshot.modelId ? { modelId: snapshot.modelId as TerminalSessionSummary["modelId"] } : {}),
    ...(effectiveWorkGroup ? { workGroup: effectiveWorkGroup } : {}),
    ...(snapshot.lead ? { lead: snapshot.lead } : {}),
    ...(parentId ? { orchestrationParentSessionId: parentId, ...(snapshot.spawnKind ? { spawnKind: snapshot.spawnKind } : {}) } : {}),
    // Nobody can have taken over a chat that isn't there yet.
    ...(parentId && snapshot.spawnKind === "peer" ? { reportingTakenOver: false } : {}),
    // Folded under its Lead, a setup that waits for the person shows only through the Lead: it asks for them there.
    // One that failed says "failed", as every chat does.
    ...(asks ? { attentionRequestedAt: snapshot.endedAt ?? snapshot.updatedAt, attentionMessage: asks } : {}),
  };
}

/**
 * Merge the launch rows the roster lists (`selectRosterChatLaunches`) into a
 * roster. A real row with the same id always wins; launch rows only fill ids
 * the roster does not have yet.
 */
export function mergeChatLaunchRows(
  sessions: TerminalSessionSummary[],
  launches: readonly Pick<ChatLaunchRowSource, "snapshot" | "hostRow" | "pendingWorkGroup">[],
  knownIds?: ReadonlySet<string>,
): TerminalSessionSummary[] {
  if (launches.length === 0) return sessions;
  const present = new Set(sessions.map((session) => session.id));
  const additions: TerminalSessionSummary[] = [];
  for (const { snapshot, hostRow, pendingWorkGroup } of launches) {
    const id = chatLaunchRowId(snapshot);
    if (present.has(id) || knownIds?.has(id)) continue;
    present.add(id);
    if (hostRow) {
      additions.push(pendingWorkGroup ? { ...hostRow, workGroup: pendingWorkGroup.workGroup } : hostRow);
    } else {
      additions.push(buildChatLaunchSessionRow(snapshot, pendingWorkGroup));
    }
  }
  if (additions.length === 0) return sessions;
  return [...additions, ...sessions].sort((left, right) => {
    const l = Date.parse(left.startedAt);
    const r = Date.parse(right.startedAt);
    return (Number.isFinite(r) ? r : 0) - (Number.isFinite(l) ? l : 0);
  });
}

/* ── Thread stand-ins ─────────────────────────────────────────────────── */

/** The host's own `lane_setup` card (shared builder), stamped for the local stand-in. */
export function buildLaneSetupCardPayload(snapshot: ChatLaunchSnapshot, nowMs = Date.now()): AdeCardPayload {
  return {
    ...buildLaneSetupCard(snapshot, nowMs),
    createdAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
  };
}

/** `user_message.metadata` key carrying a queued launch message's delivery failure. */
export { LAUNCH_DELIVERY_ERROR_METADATA_KEY };

/** `user_message.metadata` key of the stand-in opening prompt: true until the agent starts and gets it. */
export const LAUNCH_PROMPT_PENDING_METADATA_KEY = "launchPromptPending";

/**
 * Queued messages the thread shows. Before the agent starts, all of them.
 * After, the queue is only non-empty while the host delivers it; a message
 * that is merely mid-delivery is hidden (its real row is about to land), but
 * once one has failed it and every message waiting behind it stay visible —
 * the failed one as "couldn't send" — until the host delivers them.
 */
function visibleQueuedMessages(snapshot: ChatLaunchSnapshot): ChatLaunchSnapshot["queuedMessages"] {
  if (!snapshot.agentStarted) return snapshot.queuedMessages;
  const firstFailed = snapshot.queuedMessages.findIndex((queued) => Boolean(queued.deliveryError?.trim()));
  return firstFailed < 0 ? [] : snapshot.queuedMessages.slice(firstFailed);
}

/**
 * Event types that visibly render a message, card, or tool row in the chat
 * transcript. Typed against `AgentChatEvent["type"]` so any new control or
 * telemetry event type stays treated as non-visual and cannot blank out a
 * reconnecting launch thread before real transcript rows arrive.
 */
const VISIBLE_THREAD_EVENT_TYPES: ReadonlySet<AgentChatEvent["type"]> = new Set<AgentChatEvent["type"]>([
  "user_message",
  "text",
  "reasoning",
  "tool_call",
  "tool_result",
  "file_change",
  "command",
  "plan",
  "approval_request",
  "structured_question",
  "error",
  "ade_card",
  "cloud_artifact",
  "subagent_started",
  "subagent_progress",
  "subagent_result",
  "tool_use_summary",
  "scheduled_work_update",
  "context_compact",
  "codex_context_compaction",
  "codex_sleep",
  "conversation_reset",
  "queue_recovery",
  "api_retry",
  "system_notice",
  "model_handoff",
  "completion_report",
  "web_search",
  "auto_approval_review",
  "codex_image_generation",
  "codex_image_view",
  "generated_media",
  "codex_turn_stalled",
  "turn_health",
  "turn_resumable",
  "codex_turn_recovery",
  "turn_recovery",
  "cto_learned",
  "mission_state",
  "mission_features",
  "mission_progress",
]);

/** Whether `events` contains at least one row that visibly renders in the transcript. */
export function hasVisibleChatThreadEvents(events: readonly AgentChatEventEnvelope[]): boolean {
  return events.some((envelope) => VISIBLE_THREAD_EVENT_TYPES.has(envelope.event.type));
}

/**
 * Whether the pane should keep synthesizing the launch's opening prompt and
 * setup card into the thread. Stays active until the real opening prompt and
 * setup card arrive (unless the thread has already trimmed/paged past its
 * head), and whenever `displayEvents` has no visible rows yet — preventing a
 * blank black screen if a remote/cloud session reconnects mid-launch.
 */
export function shouldSynthesizeChatLaunchThread(
  snapshot: ChatLaunchSnapshot | null | undefined,
  displayEvents: readonly AgentChatEventEnvelope[],
  options?: {
    launchQueuesComposer?: boolean;
    headTrimmedOrPaged?: boolean;
  },
): boolean {
  if (!snapshot || snapshot.phase === "cancelled") return false;
  if (options?.launchQueuesComposer || !snapshot.sessionCreated || snapshot.queuedMessages.length > 0) return true;
  if (displayEvents.length === 0 || !hasVisibleChatThreadEvents(displayEvents)) return true;
  if (options?.headTrimmedOrPaged) return false;
  const cardId = laneSetupCardId(snapshot.launchId);
  const hasRealUserMessage = displayEvents.some((envelope) => envelope.event.type === "user_message");
  const hasRealCard = displayEvents.some((envelope) => (
    envelope.event.type === "ade_card" && envelope.event.cardId === cardId
  ));
  return !hasRealUserMessage || !hasRealCard;
}

/**
 * Whether the chat should show a live working indicator right after a launch's
 * agent started (`Start now` or `phase: "background"`), before the remote brain
 * has delivered the first `status: started` / streaming event or session
 * summary. Drops immediately once real turn state takes over, the opening turn
 * finishes, the session awaits input, or the computer goes away.
 */
export function isChatLaunchStartingFirstTurn(args: {
  chatLaunch: ChatLaunchSnapshot | null | undefined;
  events: readonly AgentChatEventEnvelope[];
  selectedSession: Pick<AgentChatSessionSummary, "status" | "awaitingInput" | "currentTurnStartedAt" | "lastActivityAt"> | null | undefined;
  turnActive: boolean;
  rowTurnEnded?: boolean;
  awaitingInput: boolean;
  computerResting: boolean;
  computerGone: boolean;
}): boolean {
  const { chatLaunch, events, selectedSession, turnActive, rowTurnEnded = false, awaitingInput, computerResting, computerGone } = args;
  if (!chatLaunch || chatLaunch.kind !== "chat" || !chatLaunch.agentStarted) return false;
  if (chatLaunch.phase === "failed" || chatLaunch.phase === "cancelled") return false;
  if (turnActive || rowTurnEnded || awaitingInput || computerResting || computerGone) return false;
  if (selectedSession?.status === "ended" || selectedSession?.awaitingInput === true) return false;
  // If the latest turn in the transcript already reached a terminal mark
  // (`done` or non-`started` `status` with no newer turn after it), never hold
  // a stale working indicator. Transient `error` events do not end a turn.
  if (transcriptLatestTurnIsTerminal(events)) return false;
  // If the hydrated session summary already reports idle (with no active turn)
  // and real assistant/tool output has landed, the opening turn is over.
  if (selectedSession && selectedSession.status === "idle" && !selectedSession.currentTurnStartedAt) {
    const hasAssistantWork = events.some((envelope) => {
      const type = envelope.event.type;
      return type === "text" || type === "reasoning" || type === "tool_call" || type === "tool_result" || type === "command";
    });
    if (hasAssistantWork) return false;
    const summaryAt = Date.parse(selectedSession.lastActivityAt);
    const agentStage = chatLaunch.stages.find((stage) => stage.id === "agent");
    const handoffAt = Date.parse(agentStage?.endedAt ?? agentStage?.startedAt ?? chatLaunch.updatedAt);
    // A summary stamped well after the agent started with idle status means the turn finished.
    if (Number.isFinite(summaryAt) && Number.isFinite(handoffAt) && summaryAt > handoffAt + 2_000) return false;
  }
  return true;
}

/** Timestamp (epoch ms) when the launch handed off to its agent, for the live working timer. */
export function chatLaunchFirstTurnStartedAtMs(snapshot: ChatLaunchSnapshot | null | undefined): number | null {
  if (!snapshot?.agentStarted) return null;
  const agentStage = snapshot.stages.find((stage) => stage.id === "agent");
  const iso = agentStage?.endedAt ?? agentStage?.startedAt ?? snapshot.updatedAt;
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The thread a pending chat shows: the opening prompt, the setup card, and any
 * message queued while the lane was being set up (including, after the agent
 * started, any the host could not deliver yet). Real transcript rows replace
 * each stand-in as they arrive (the user bubble by type, the card by cardId).
 */
export function buildChatLaunchThreadEvents(
  snapshot: ChatLaunchSnapshot,
  realEvents: readonly AgentChatEventEnvelope[],
): AgentChatEventEnvelope[] {
  const sessionId = snapshot.sessionId ?? snapshot.launchId;
  const cardId = laneSetupCardId(snapshot.launchId);
  const firstRealUserMessageIndex = realEvents.findIndex((envelope) => envelope.event.type === "user_message");
  const hasRealUserMessage = firstRealUserMessageIndex >= 0;
  const hasRealCard = realEvents.some((envelope) => (
    envelope.event.type === "ade_card" && envelope.event.cardId === cardId
  ));
  const syntheticCard: AgentChatEventEnvelope | null = hasRealCard
    ? null
    : {
      sessionId,
      timestamp: snapshot.startedAt,
      event: { type: "ade_card", ...buildLaneSetupCardPayload(snapshot) },
    };
  const out: AgentChatEventEnvelope[] = [];
  if (!hasRealUserMessage) {
    // An older host drops the opening message's issues; this window still has what it sent.
    const contextAttachments = snapshot.prompt.contextAttachments
      ?? getChatLaunchLocalRecord(snapshot.launchId)?.args.chat?.message.contextAttachments;
    const attachments = cloudLaunchPromptAttachments(snapshot);
    out.push({
      sessionId,
      timestamp: snapshot.startedAt,
      event: {
        type: "user_message",
        text: snapshot.prompt.text,
        ...(snapshot.prompt.displayText ? { displayText: snapshot.prompt.displayText } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(contextAttachments?.length ? { contextAttachments } : {}),
        messageId: `launch-prompt:${snapshot.launchId}`,
        metadata: { [LAUNCH_PROMPT_PENDING_METADATA_KEY]: !snapshot.agentStarted },
      },
    });
    if (syntheticCard) out.push(syntheticCard);
    out.push(...realEvents);
  } else if (syntheticCard) {
    // Place the setup card immediately under the opening user message so it
    // never renders below agent replies or tool calls that arrived early.
    out.push(...realEvents.slice(0, firstRealUserMessageIndex + 1));
    out.push(syntheticCard);
    out.push(...realEvents.slice(firstRealUserMessageIndex + 1));
  } else {
    out.push(...realEvents);
  }
  for (const queued of visibleQueuedMessages(snapshot)) {
    const problem = queued.deliveryError?.trim() || null;
    const deliveryError = problem && snapshot.cloud?.computerGone ? LAUNCH_MESSAGE_LOST_SENTENCE : problem;
    out.push({
      sessionId,
      timestamp: queued.createdAt,
      event: {
        type: "user_message",
        text: queued.text,
        ...(queued.displayText ? { displayText: queued.displayText } : {}),
        ...(queued.attachments?.length ? { attachments: queued.attachments } : {}),
        ...(queued.contextAttachments?.length ? { contextAttachments: queued.contextAttachments } : {}),
        messageId: `launch-queued:${queued.id}`,
        ...(deliveryError
          ? { deliveryState: "failed" as const, metadata: { [LAUNCH_DELIVERY_ERROR_METADATA_KEY]: deliveryError } }
          : { deliveryState: "queued" as const }),
      },
    });
  }
  return out;
}
