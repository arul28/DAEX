import type {
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatRecoverCodexTurnArgs,
  AgentChatRecoverCodexTurnResult,
  AgentChatRecoverTurnArgs,
  AgentChatRecoverTurnResult,
  AgentChatTurnRecoveryAction,
} from "../../../shared/types";
import { CODEX_RECOVERY_ACTION_BY_TURN_ACTION } from "../../../shared/types";
import { recoveryHealthKey, STALE_TURN_CODE, turnHealthKey } from "../../../shared/chatTranscript";
import { BRAND } from "../../../shared/brand";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { Logger } from "../logging/logger";
import { nowIso } from "../shared/utils";
import { createChatQuietWatchdog, formatQuietMinutes, type ChatQuietWatchdog, type QuietEvidence, type QuietInfo, type QuietResolution } from "./chatQuietWatchdog";

/**
 * What ADE does when a chat's turn goes quiet, for every provider: the
 * "<Provider> hasn't answered in N minutes — Restart / Keep waiting" card, and
 * the card's two actions. The watchdog that notices the silence is
 * `chatQuietWatchdog.ts`; this module owns it and everything after it fires.
 *
 * ADE never restarts, resends, or starts a queue here on its own. Each action
 * on the card is the user's, and the card's client sends it with the chat's
 * pin, so it reaches the machine this chat runs on.
 */

type TurnHealthEvent = Extract<AgentChatEvent, { type: "turn_health" }>;

export function staleTurnError(message: string): AdeExpectedError {
  return Object.assign(new AdeExpectedError(message, "user"), { code: STALE_TURN_CODE });
}

export type QuietTurnReason =
  | "no_output"
  | "no_progress"
  | "runtime_state_unknown"
  /** The provider says it waits on the person, but no card ever opened here (Codex). */
  | "waiting_on_approval"
  | "waiting_on_input";

/**
 * The quiet card's actions. The card draws exactly these (`supportedActions`
 * is the only source of its buttons), so a provider offers only what its
 * `recoverTurn` answers: Codex can also nudge and retry on the same server.
 */
export function quietCardActions(provider: string): AgentChatTurnRecoveryAction[] {
  return provider === "codex"
    ? ["wait", "restart_resume", "nudge", "retry_same_runtime"]
    : ["wait", "restart_resume"];
}

/**
 * The legacy `codex_turn_stalled` for a quiet card, derived in this one place
 * and sent beside `turn_health` while iPhones that draw only it are in use.
 * Current clients ignore it.
 */
export function legacyCodexStallFor(
  health: Extract<AgentChatEvent, { type: "turn_health" }>,
  args: { threadId?: string | null; parentSessionId?: string | null },
): Extract<AgentChatEvent, { type: "codex_turn_stalled" }> {
  const recoveryOptions = health.supportedActions.flatMap((action) =>
    action === "resume_turn" ? [] : [CODEX_RECOVERY_ACTION_BY_TURN_ACTION[action]]);
  return {
    type: "codex_turn_stalled",
    turnId: health.turnId,
    ...(args.threadId ? { threadId: args.threadId } : {}),
    reason: health.reason === "runtime_state_unknown" ? "app_server_state_unknown" : health.reason,
    message: health.message,
    recoveryOptions,
    ...(health.sourceSessionId ? { sourceSessionId: health.sourceSessionId } : {}),
    ...(args.parentSessionId ? { parentSessionId: args.parentSessionId } : {}),
    detectedAt: health.detectedAt,
    turnStartedAt: health.turnStartedAt,
    lastProgressAt: health.lastProgressAt,
    automaticRecoveryAttempted: health.automaticRecoveryAttempted,
  };
}
export type TurnRecoveryState = "recovering" | "recovered" | "failed";
/** A turn-health card's actions other than Resume (which reports on its own). */
export type TurnHealthCardAction = Exclude<AgentChatTurnRecoveryAction, "resume_turn">;

/** The part of the chat service's session this module reads. */
export type QuietTurnSession = {
  session: {
    id: string;
    provider: string;
    model?: string | null;
    threadId?: string | null;
    orchestrationParentSessionId?: string | null;
  };
  deleted?: boolean;
  closed?: boolean;
  /** Running commands or tools with buffered output: work, not silence. */
  turnOpenWork?: Set<string>;
};

/** The receipt a quiet card becomes once its silence is over. */
const QUIET_ENDED_COPY: Record<QuietResolution, (name: string) => string> = {
  activity: (name) => `${name} is answering again.`,
  helper: (name) => `${name}'s subagent is working.`,
  helper_ended: (name) => `${name}'s background work ended.`,
  ended: (name) => `${name}'s turn ended.`,
};

/** While a card is up, how often the agent's records are read for helper work no event reports. */
const CARD_EVIDENCE_POLL_MS = 15_000;

/** Whose model stopped answering, for a provider that runs other makers' models. */
function modelMakerName(model: string | null | undefined): string {
  const id = (model ?? "").toLowerCase();
  if (id.includes("gemini")) return "Gemini";
  if (id.includes("claude")) return "Claude";
  if (id.includes("gpt")) return "GPT";
  return "The model";
}

export type QuietTurnHandlerDeps<TManaged extends QuietTurnSession> = {
  logger: Pick<Logger, "info" | "warn">;
  /** The live session, or null once it is gone. */
  getManaged: (sessionId: string) => TManaged | null;
  /** The orchestration parent the card is mirrored into (loaded if needed). */
  resolveParent: (parentSessionId: string) => TManaged | null;
  emitChatEvent: (managed: TManaged, event: AgentChatEvent) => void;
  persistChatState: (managed: TManaged) => void;
  turnRunning: (managed: TManaged) => boolean;
  /** The user owes an answer (an approval, a question). */
  pendingInputItemId: (managed: TManaged) => string | null;
  /**
   * Raise the chat's Needs-you attention (and its notification) once, for a
   * turn that has waited on the person past the quiet threshold.
   */
  raiseWaitingAttention?: (managed: TManaged, message: string) => void;
  /**
   * A person's action on a turn-health card went through or failed (never
   * Resume, never the parent's mirrored copy). For product analytics: no
   * chat, turn, or message.
   */
  onRecoveryOutcome?: (managed: TManaged, event: { action: TurnHealthCardAction; outcome: "completed" | "failed" }) => void;
  /**
   * A provider with its own reading of the silence (Codex's app-server).
   * Returns true when it handled the silence itself.
   */
  handleProviderQuiet?: (managed: TManaged, info: QuietInfo) => boolean;
  /**
   * The agent's own records about a silence that began at `sinceMs`. Null for
   * an agent that keeps none DAEX can read.
   */
  quietEvidence?: (managed: TManaged, sinceMs: number) => QuietEvidence | null;
  /** Codex keeps its own restart (`recoverCodexTurn`, the legacy wire call). */
  recoverCodexTurn: (args: AgentChatRecoverCodexTurnArgs) => Promise<AgentChatRecoverCodexTurnResult>;
  /**
   * `resume_turn`: continue an interrupted (stopped, failed, crashed) turn.
   * Not a quiet-card action: the turn is over, so the watchdog has no say.
   * Absent for a host that cannot resume any provider's turn.
   */
  resumeTurn?: (managed: TManaged, args: AgentChatRecoverTurnArgs) => Promise<AgentChatRecoverTurnResult>;
  /** Restart, step by step, the way Restart session does. */
  restart: {
    /** Stop the turn and set the queue aside (restorable). */
    stopTurn: (managed: TManaged) => Promise<void>;
    /** After the stop: a provider whose silent thread can be wedged rotates it (Cursor). */
    afterStop: (managed: TManaged, turnId: string) => Promise<void>;
    /** End the provider process, keeping the conversation. */
    endProviderProcess: (managed: TManaged) => void;
    /** The fresh process picks up the user's last request, in ADE's words. */
    resumeLastRequest: (managed: TManaged) => Promise<void>;
  };
};

export type QuietTurnHandler<TManaged extends QuietTurnSession> = ReturnType<typeof createQuietTurnHandler<TManaged>>;

export function createQuietTurnHandler<TManaged extends QuietTurnSession>(deps: QuietTurnHandlerDeps<TManaged>) {
  const { logger } = deps;
  /** Turns whose quiet card is up, per chat: one card per silence. */
  const cardTurnIds = new Map<string, Set<string>>();
  /** Card actions running, keyed `sessionId:turnId`, for every provider. */
  const recoveriesInFlight = new Set<string>();
  /**
   * Clicks running through `recoverTurn`, per `sessionId:turnId`, oldest
   * first. Each call owns its own entry (whether its progress already
   * reported its analytics outcome) and removes only that entry, so a click
   * refused as busy never touches the click that is running.
   */
  const clicksInFlight = new Map<string, Array<{ reported: boolean }>>();
  /** One per chat whose card is up and whose agent keeps records (`watchEvidenceBehindCard`). */
  const evidencePolls = new Map<string, ReturnType<typeof setInterval>>();

  /** A person's click the host refused before it ran: one `failed` outcome. */
  const noteRefusedClick = (managed: TManaged, action: AgentChatTurnRecoveryAction): void => {
    if (action === "resume_turn") return;
    deps.onRecoveryOutcome?.(managed, { action, outcome: "failed" });
  };

  const watchdog: ChatQuietWatchdog = createChatQuietWatchdog({
    onQuiet: (info) => handleQuiet(info),
    onQuietResolved: (sessionId, turnId, how) => resolveCard(sessionId, turnId, how),
    onSleptThrough: (sessionId, turnId, lateMs) =>
      logger.info("agent_chat.quiet_watch_slept_through", { sessionId, turnId, lateMs }),
  });

  /** The key a card's "Still waiting on you" is posted under, apart from its turn's quiet card; once per card. */
  const waitingKey = (turnId: string, pendingItemId: string): string => `${turnId}#waiting_on_you#${pendingItemId}`;

  const stopEvidencePoll = (sessionId: string): void => {
    const poll = evidencePolls.get(sessionId);
    if (poll) clearInterval(poll);
    evidencePolls.delete(sessionId);
  };

  /** Forget this turn's posted keys; true when its quiet card was up. */
  const dropCard = (sessionId: string, turnId: string): boolean => {
    const posted = cardTurnIds.get(sessionId);
    if (!posted) return false;
    const hadCard = posted.has(turnId);
    if (hadCard) stopEvidencePoll(sessionId);
    for (const key of [...posted]) {
      if (key === turnId || key.startsWith(`${turnId}#waiting_on_you#`)) posted.delete(key);
    }
    if (posted.size === 0) cardTurnIds.delete(sessionId);
    return hadCard;
  };

  /**
   * The silence behind a card nobody acted on is over. A later silence in the
   * same turn gets a card of its own, and this one becomes a receipt (here and
   * in an orchestration parent) that no longer offers Restart on a working
   * turn.
   */
  const resolveCard = (sessionId: string, turnId: string, how: QuietResolution): void => {
    if (!dropCard(sessionId, turnId)) return;
    const managed = deps.getManaged(sessionId);
    if (!managed || managed.deleted) return;
    logger.info("agent_chat.turn_quiet_resolved", { sessionId, turnId, how });
    const name = providerDisplayLabel(managed.session.provider, "The agent");
    emitTurnRecovery(managed, {
      turnId,
      state: "recovered",
      message: QUIET_ENDED_COPY[how](name),
      automatic: true,
      action: "wait",
    });
    deps.persistChatState(managed);
  };

  const unresolvedCards = (sessionId: string, entries: readonly AgentChatEventEnvelope[]) => {
    const open = new Map<string, TurnHealthEvent>();
    for (const { event } of entries) {
      if (event.type === "turn_health" && event.supportedActions?.length) {
        open.set(turnHealthKey(event, sessionId), event);
      } else if ((event.type === "turn_recovery" || event.type === "codex_turn_recovery")
        && event.state === "recovered" && event.action !== "resume_turn") {
        const key = recoveryHealthKey(event, sessionId, open.values());
        if (key) open.delete(key);
      }
    }
    return open;
  };

  // A restart loses the watchdog's posted set, but both copies of a quiet
  // card survive. Repair each transcript independently on load: never open or
  // write into another chat just because its id appears in this transcript.
  const reconcilePersistedCards = (
    managed: TManaged,
    entries: readonly AgentChatEventEnvelope[],
    mayReconcile: (sessionId: string) => boolean,
  ): void => {
    const sessionId = managed.session.id;
    const open = unresolvedCards(sessionId, entries);
    if (!open.size || !mayReconcile(sessionId)) return;
    for (const card of open.values()) {
      const sourceSessionId = card.sourceSessionId?.trim() || sessionId;
      if (sourceSessionId !== sessionId && !mayReconcile(sourceSessionId)) continue;
      const owner = deps.getManaged(sourceSessionId);
      if (owner && !owner.deleted && owner.session.provider === card.provider && deps.turnRunning(owner)) {
        const watch = watchdog.get(sourceSessionId);
        if (!watch || watch.turnId === card.turnId) continue;
      }
      if (recoveriesInFlight.has(`${sourceSessionId}:${card.turnId}`)) continue;
      deps.emitChatEvent(managed, {
        type: "turn_recovery",
        sourceSessionId,
        provider: card.provider,
        turnId: card.turnId,
        state: "recovered",
        automatic: true,
        action: "wait",
        at: nowIso(),
        recoveryCount: card.recoveryCount,
        message: `${providerDisplayLabel(card.provider, "The agent")}'s turn ended.`,
      });
    }
  };

  /** Remember a posted key for this chat; false when it was already posted. */
  const markPosted = (sessionId: string, key: string): boolean => {
    const posted = cardTurnIds.get(sessionId) ?? new Set<string>();
    if (posted.has(key)) return false;
    posted.add(key);
    while (posted.size > 64) {
      const [oldest] = posted;
      if (!oldest) break;
      posted.delete(oldest);
    }
    cardTurnIds.set(sessionId, posted);
    return true;
  };

  /**
   * The turn is quiet because the agent waits on the person (an open card).
   * The agent is not stuck, and the open card already says it waits, so no
   * card goes in the transcript: this raises the chat's Needs-you attention
   * once. Once per silence; an answer that brings the agent back clears it,
   * so a later real silence still gets the quiet card.
   */
  const postWaitingOnYou = (
    managed: TManaged,
    args: { turnId: string; pendingItemId: string; silentMs: number },
  ): void => {
    const sessionId = managed.session.id;
    if (!markPosted(sessionId, waitingKey(args.turnId, args.pendingItemId))) return;
    const provider = managed.session.provider;
    const name = providerDisplayLabel(provider, "The agent");
    const message = `Still waiting on you. ${name} is paused until you answer the open card.`;
    logger.info("agent_chat.turn_waiting_on_you", {
      sessionId,
      provider,
      turnId: args.turnId,
      silentMs: args.silentMs,
    });
    try {
      deps.raiseWaitingAttention?.(managed, message);
    } catch (error) {
      // A failed Needs-you flag must not stop the watch.
      logger.warn("agent_chat.turn_waiting_attention_failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Post the quiet card (once per silence), mirrored into an orchestration parent. */
  const postCard = (
    managed: TManaged,
    args: {
      turnId: string;
      reason: QuietTurnReason;
      turnStartedAt: number;
      lastProgressAt: number;
      silentMs: number;
      /** Only from the agent's own record of it. DAEX never retries here itself. */
      providerRetry?: QuietEvidence["retry"];
    },
  ): void => {
    const sessionId = managed.session.id;
    if (!markPosted(sessionId, args.turnId)) return;
    const provider = managed.session.provider;
    const name = providerDisplayLabel(provider, "The agent");
    const message = args.reason === "waiting_on_approval" || args.reason === "waiting_on_input"
      ? `${name} says it's waiting for ${args.reason === "waiting_on_approval" ? "an approval" : "your answer"}, but no card reached ${BRAND.NAME} in ${formatQuietMinutes(args.silentMs)}. Restart ${name}, or keep waiting.`
      : args.providerRetry
        ? `${modelMakerName(managed.session.model)} ${args.providerRetry.cause === "silent" ? "stopped responding" : "could not answer"}. ${name} is retrying. Restart ${name}, or keep waiting.`
        : `${name} hasn't answered in ${formatQuietMinutes(args.silentMs)}. Restart ${name}, or keep waiting.`;
    const detectedAt = nowIso();
    const turnStartedAt = new Date(args.turnStartedAt).toISOString();
    const lastProgressAt = new Date(args.lastProgressAt).toISOString();
    logger.warn("agent_chat.turn_quiet", {
      sessionId,
      provider,
      threadId: managed.session.threadId ?? null,
      turnId: args.turnId,
      reason: args.reason,
      silentMs: args.silentMs,
      ...(args.providerRetry ? { providerRetryAttempt: args.providerRetry.attempt, providerRetryCause: args.providerRetry.cause } : {}),
    });
    const health: TurnHealthEvent = {
      type: "turn_health",
      provider,
      turnId: args.turnId,
      state: "stalled",
      reason: args.reason,
      message,
      turnStartedAt,
      lastProgressAt,
      detectedAt,
      recoveryCount: 0,
      supportedActions: quietCardActions(provider),
      // Kept on the wire for older clients; ADE never restarts on its own.
      automaticRecoveryAttempted: false,
      ...(args.providerRetry ? { providerRetry: args.providerRetry } : {}),
      sourceSessionId: sessionId,
    };
    // Older Codex iPhones draw only the Codex-specific card.
    const legacyCodexStall = (parentSessionId?: string) =>
      legacyCodexStallFor(health, { threadId: managed.session.threadId, parentSessionId });
    deps.emitChatEvent(managed, health);
    if (provider === "codex") deps.emitChatEvent(managed, legacyCodexStall(managed.session.orchestrationParentSessionId ?? undefined));
    const parentSessionId = managed.session.orchestrationParentSessionId;
    if (parentSessionId && parentSessionId !== sessionId) {
      try {
        const parent = deps.resolveParent(parentSessionId);
        if (parent) {
          deps.emitChatEvent(parent, health);
          if (provider === "codex") deps.emitChatEvent(parent, legacyCodexStall(parentSessionId));
          deps.persistChatState(parent);
        }
      } catch (error) {
        logger.warn("agent_chat.turn_quiet_parent_notice_failed", {
          sessionId,
          parentSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    deps.persistChatState(managed);
  };

  /** The card comes down as soon as a helper works again, also when only the agent's own log shows it. */
  const watchEvidenceBehindCard = (sessionId: string, turnId: string, sinceMs: number): void => {
    stopEvidencePoll(sessionId);
    const poll = setInterval(() => {
      const managed = deps.getManaged(sessionId);
      const evidence = managed && !managed.deleted && !managed.closed && deps.turnRunning(managed)
        ? deps.quietEvidence?.(managed, sinceMs)
        : null;
      // The agent's process, its turn or the chat is gone: no helper can work for it.
      if (!evidence) stopEvidencePoll(sessionId);
      else if (evidence.helperActiveAt) {
        watchdog.helperActivity(sessionId, evidence.helperActiveAt, evidence.helperStopped ? "helper_ended" : "helper");
      }
    }, CARD_EVIDENCE_POLL_MS);
    (poll as { unref?: () => void }).unref?.();
    evidencePolls.set(sessionId, poll);
  };

  /**
   * The watchdog fired. A silence the chat can explain (the user owes an
   * answer, a command is still running, a helper is at work, a provider's own
   * reading shows the turn moved on) is watched again; anything else posts the
   * card.
   */
  const handleQuiet = (info: QuietInfo): void => {
    const managed = deps.getManaged(info.sessionId);
    if (!managed || managed.deleted || managed.closed) {
      watchdog.clear(info.sessionId);
      return;
    }
    // An open card explains the silence for every provider, so it is read
    // before a provider's own quiet handling (Codex's claims every live
    // runtime and would swallow the reminder). A dropped compaction end is
    // still the provider's to repair.
    const pendingItemId = info.phase !== "compaction" && deps.turnRunning(managed) ? deps.pendingInputItemId(managed) : null;
    if (!pendingItemId && deps.handleProviderQuiet?.(managed, info)) return;
    // The watch is this turn's (a terminal event clears it), so a chat that
    // is still mid-turn is still in the turn that went quiet.
    if (!deps.turnRunning(managed)) {
      watchdog.clear(info.sessionId, info.turnId);
      return;
    }
    if (pendingItemId) {
      // Not a stall: raise Needs you once and keep watching. The card waits
      // for the person with no cutoff.
      postWaitingOnYou(managed, {
        turnId: info.turnId,
        pendingItemId,
        silentMs: info.silentMs,
      });
      watchdog.silenceExplained(info.sessionId, info.turnId);
      return;
    }
    if (info.phase === "mid_turn" && (managed.turnOpenWork?.size ?? 0) > 0) {
      logger.info("agent_chat.quiet_watch_suspended", { sessionId: info.sessionId, turnId: info.turnId, reason: "open_work" });
      watchdog.silenceExplained(info.sessionId, info.turnId);
      return;
    }
    const evidence = deps.quietEvidence?.(managed, info.waitingSince) ?? null;
    if (evidence?.helperActiveAt) {
      logger.info("agent_chat.quiet_watch_suspended", { sessionId: info.sessionId, turnId: info.turnId, reason: "helper_active" });
      watchdog.helperActivity(info.sessionId, evidence.helperActiveAt);
      return;
    }
    postCard(managed, {
      turnId: info.turnId,
      reason: info.phase === "first_event" ? "no_output" : "no_progress",
      turnStartedAt: info.startedAt,
      lastProgressAt: info.silentSince,
      silentMs: info.silentMs,
      providerRetry: evidence?.retry ?? null,
    });
    // From the silence's start, not from now: step times are whole seconds, and
    // every step since then is new, since the evidence above held none.
    if (evidence) watchEvidenceBehindCard(info.sessionId, info.turnId, info.waitingSince);
  };

  /**
   * Run one card action, one at a time per turn. The card it answers comes
   * down, so the watchdog can post a fresh one if the turn goes quiet again.
   */
  const runRecovery = async <T>(sessionId: string, turnId: string, busyMessage: string, run: () => Promise<T>): Promise<T> => {
    const key = `${sessionId}:${turnId}`;
    if (recoveriesInFlight.has(key)) throw new AdeExpectedError(busyMessage, "user");
    recoveriesInFlight.add(key);
    dropCard(sessionId, turnId);
    try {
      return await run();
    } finally {
      recoveriesInFlight.delete(key);
    }
  };

  /**
   * Keep waiting: watch the same turn again from now; if it stays silent, a
   * new card comes up. The answered card becomes its receipt.
   */
  const waitAgain = (managed: TManaged, turnId: string, waitingFor: string): void => {
    const sessionId = managed.session.id;
    if (!watchdog.keepWaiting(sessionId, turnId)) {
      watchdog.arm({ sessionId, provider: managed.session.provider, turnId });
    }
    emitTurnRecovery(managed, {
      turnId,
      state: "recovered",
      message: `Continuing to wait for ${waitingFor}.`,
      automatic: false,
      action: "wait",
    });
    deps.persistChatState(managed);
  };

  /** A card action's progress or receipt, plus the legacy Codex event older Codex clients draw. */
  const emitTurnRecovery = (
    managed: TManaged,
    args: {
      turnId: string;
      state: TurnRecoveryState;
      message: string;
      automatic: boolean;
      /** Restart unless said otherwise; only a restart has a legacy Codex twin. */
      action?: AgentChatTurnRecoveryAction;
    },
  ): void => {
    const at = nowIso();
    const action = args.action ?? "restart_resume";
    const emitTo = (target: TManaged): void => {
      deps.emitChatEvent(target, {
        type: "turn_recovery",
        sourceSessionId: managed.session.id,
        provider: managed.session.provider,
        turnId: args.turnId,
        action,
        state: args.state,
        message: args.message,
        automatic: args.automatic,
        at,
        recoveryCount: 1,
      });
      if (managed.session.provider !== "codex" || action !== "restart_resume") return;
      deps.emitChatEvent(target, {
        type: "codex_turn_recovery",
        sourceSessionId: managed.session.id,
        provider: managed.session.provider,
        turnId: args.turnId,
        action: "restart_resume_thread",
        state: args.state,
        message: args.message,
        automatic: args.automatic,
        at,
      });
    };
    emitTo(managed);
    if (args.state !== "recovering" && action !== "resume_turn" && !args.automatic) {
      // The running click is the oldest one not yet reported: a refused click
      // never emits progress.
      const running = clicksInFlight.get(`${managed.session.id}:${args.turnId.trim()}`)?.find((click) => !click.reported);
      if (running) running.reported = true;
      deps.onRecoveryOutcome?.(managed, { action, outcome: args.state === "recovered" ? "completed" : "failed" });
    }
    // A quiet card is mirrored into the orchestration parent (`postCard`), so
    // its progress is too: the parent's copy shows "Restarting…" and becomes
    // its receipt like the child's. A Resume card lives only in the child.
    const parentSessionId = managed.session.orchestrationParentSessionId;
    if (action === "resume_turn" || !parentSessionId || parentSessionId === managed.session.id) return;
    try {
      const parent = deps.resolveParent(parentSessionId);
      if (!parent) return;
      emitTo(parent);
      deps.persistChatState(parent);
    } catch (error) {
      logger.warn("agent_chat.turn_recovery_parent_notice_failed", {
        sessionId: managed.session.id,
        parentSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * Every provider but Codex restarts the way Restart session does: stop the
   * turn, end the provider process, keep the conversation. Queued follow-ups
   * are set aside as a restorable "cancelled" group, never run by the restart.
   * Then the fresh process picks up the user's last request from an
   * ADE-written message (an ADE row, not the user's bubble).
   */
  const recoverQuietTurn = async (
    managed: TManaged,
    { sessionId, turnId, action }: AgentChatRecoverTurnArgs,
  ): Promise<AgentChatRecoverTurnResult> => {
    const normalizedTurnId = turnId.trim();
    if (!normalizedTurnId) throw new AdeExpectedError("Turn recovery requires a turn id.", "user");
    const name = providerDisplayLabel(managed.session.provider, "The agent");
    if (!deps.turnRunning(managed) || watchdog.get(sessionId)?.turnId !== normalizedTurnId) {
      // The turn ended between the prompt and the click: a normal race, not a fault.
      throw staleTurnError(`This ${name} turn is no longer running.`);
    }
    if (action !== "wait" && action !== "restart_resume") {
      throw new AdeExpectedError(`${name} turns offer Restart or Keep waiting.`, "user");
    }
    return await runRecovery(sessionId, normalizedTurnId, `A recovery action is already running for this ${name} turn.`, async () => {
      if (action === "wait") {
        waitAgain(managed, normalizedTurnId, name);
        return { action, turnId: normalizedTurnId, status: "waiting" };
      }
      const emit = (state: TurnRecoveryState, message: string) =>
        emitTurnRecovery(managed, { turnId: normalizedTurnId, state, message, automatic: false });
      try {
        emit("recovering", `Restarting ${name}.`);
        watchdog.clear(sessionId, normalizedTurnId);
        // Stop and set the queue aside first, so nothing the user queued
        // starts in the gap or ahead of the resumed request.
        await deps.restart.stopTurn(managed);
        await deps.restart.afterStop(managed, normalizedTurnId);
        deps.restart.endProviderProcess(managed);
        deps.persistChatState(managed);
        await deps.restart.resumeLastRequest(managed);
        emit("recovered", `${name} restarted and picked up your last request.`);
        deps.persistChatState(managed);
        return { action, turnId: normalizedTurnId, status: "resumed" };
      } catch (error) {
        emit("failed", error instanceof Error ? error.message : String(error));
        deps.persistChatState(managed);
        throw error;
      }
    });
  };

  /** The quiet card's actions, for every provider. Codex keeps its own restart. */
  const recoverTurn = async (
    managed: TManaged,
    args: AgentChatRecoverTurnArgs,
  ): Promise<AgentChatRecoverTurnResult> => {
    if (args.provider && args.provider !== managed.session.provider) {
      throw staleTurnError("This turn belongs to a previous provider.");
    }
    if (args.action === "resume_turn") {
      if (!deps.resumeTurn) {
        const name = providerDisplayLabel(managed.session.provider, "The agent");
        throw new AdeExpectedError(`${name} turns cannot be resumed.`, "user");
      }
      return await deps.resumeTurn(managed, args);
    }
    const action = args.action;
    // A click refused before any progress (the turn ended meanwhile, another
    // action runs) is still one click: counted as failed, once.
    const clickKey = `${managed.session.id}:${args.turnId.trim()}`;
    const click = { reported: false };
    clicksInFlight.set(clickKey, [...(clicksInFlight.get(clickKey) ?? []), click]);
    try {
      if (managed.session.provider === "codex") {
        const result = await deps.recoverCodexTurn({
          sessionId: args.sessionId,
          turnId: args.turnId,
          action: CODEX_RECOVERY_ACTION_BY_TURN_ACTION[action],
        });
        return { action, turnId: result.turnId, status: result.status };
      }
      return await recoverQuietTurn(managed, args);
    } catch (error) {
      if (!click.reported) noteRefusedClick(managed, action);
      throw error;
    } finally {
      const remaining = (clicksInFlight.get(clickKey) ?? []).filter((entry) => entry !== click);
      if (remaining.length) clicksInFlight.set(clickKey, remaining);
      else clicksInFlight.delete(clickKey);
    }
  };

  return {
    /** The shared quiet watchdog (`chatQuietWatchdog.ts`), fed from the chat's event stream. */
    watchdog,
    unresolvedCards,
    reconcilePersistedCards,
    postCard,
    runRecovery,
    waitAgain,
    emitTurnRecovery,
    recoverTurn,
    noteRefusedClick,
    /** The chat is gone: drop its watch and its card bookkeeping. */
    forget: (sessionId: string): void => {
      watchdog.clear(sessionId);
      stopEvidencePoll(sessionId);
      cardTurnIds.delete(sessionId);
    },
    dispose: (): void => {
      watchdog.dispose();
      for (const sessionId of [...evidencePolls.keys()]) stopEvidencePoll(sessionId);
      cardTurnIds.clear();
      recoveriesInFlight.clear();
      clicksInFlight.clear();
    },
  };
}
