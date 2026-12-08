import { useCallback, useSyncExternalStore } from "react";
import { ArrowClockwise, BellRinging, Hourglass } from "@phosphor-icons/react";
import type {
  AgentChatRecoverTurnArgs,
  AgentChatRecoverTurnResult,
  AgentChatTurnRecoveryAction,
} from "../../../shared/types";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { BRAND } from "../../../shared/brand";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import { ProviderLogo } from "../shared/ProviderLogos";
import { plainErrorText } from "../../lib/plainError";
import type { TurnHealthCardRenderEvent } from "./chatTranscriptRows";
import {
  peekClosingPendingInputs,
  runTurnRecoveryClick,
  subscribeClosingPendingInputs,
  turnRecoveryClick,
} from "./closingPendingInputs";
import { AgentCardFrame, CardActionRow, CardError, CardReceipt, CardStatus, type CardAction } from "./composerCardParts";

/** The order and weight of a turn-health card's buttons. Which ones appear is `supportedActions` alone. */
const ACTION_ORDER: readonly AgentChatTurnRecoveryAction[] = ["resume_turn", "restart_resume", "wait", "nudge", "retry_same_runtime"];
const ACTION_TONE: Record<AgentChatTurnRecoveryAction, CardAction["tone"]> = {
  resume_turn: "primary",
  restart_resume: "primary",
  wait: "secondary",
  nudge: "quiet",
  retry_same_runtime: "quiet",
};

function actionLabels(action: AgentChatTurnRecoveryAction, agent: string): { label: string; busyLabel: string } {
  switch (action) {
    case "resume_turn":
      return { label: AGENT_CARD_LABELS.healthResume, busyLabel: AGENT_CARD_LABELS.healthResuming };
    case "restart_resume":
      return { label: AGENT_CARD_LABELS.healthRestart(agent), busyLabel: AGENT_CARD_LABELS.restarting };
    case "wait":
      return { label: AGENT_CARD_LABELS.healthKeepWaiting, busyLabel: AGENT_CARD_LABELS.healthKeepWaiting };
    case "nudge":
      return { label: AGENT_CARD_LABELS.healthNudge, busyLabel: AGENT_CARD_LABELS.healthNudging };
    case "retry_same_runtime":
      return { label: AGENT_CARD_LABELS.healthRetry, busyLabel: AGENT_CARD_LABELS.healthRetrying };
  }
}

/** The receipt's first words once the action went through. */
function receiptLabel(action: AgentChatTurnRecoveryAction, agent: string): string {
  switch (action) {
    case "resume_turn":
      return "Resumed";
    case "restart_resume":
      return `Restarted ${agent}`;
    case "wait":
      return "Kept waiting";
    case "nudge":
      return "Nudge sent";
    case "retry_same_runtime":
      return "Retried in this thread";
  }
}

function headlineFor(card: TurnHealthCardRenderEvent, agent: string): string {
  const health = card.health;
  if (health.type === "turn_resumable") {
    if (health.reason === "stopped") return AGENT_CARD_LABELS.resumeStoppedHeadline(agent);
    if (health.reason === "failed") return AGENT_CARD_LABELS.resumeFailedHeadline(agent);
    return AGENT_CARD_LABELS.resumeWorkerExitHeadline(agent);
  }
  if (health.reason === "waiting_on_input" && health.supportedActions.length === 0) return AGENT_CARD_LABELS.stillWaitingOnYou;
  if (health.reason === "waiting_on_approval") return AGENT_CARD_LABELS.healthWaitingApprovalHeadline(agent);
  if (health.reason === "waiting_on_input") return AGENT_CARD_LABELS.healthWaitingInputHeadline(agent);
  if (health.reason === "no_progress") return AGENT_CARD_LABELS.healthQuietHeadline(agent);
  return AGENT_CARD_LABELS.healthSlowHeadline(agent);
}

/** A quiet card's "Elapsed 6m · inactive 5m", from its own timestamps. */
export function turnHealthTiming(card: TurnHealthCardRenderEvent, formatDuration: (ms: number) => string): string {
  const health = card.health;
  if (health.type !== "turn_health") return "";
  const detectedAt = Date.parse(health.detectedAt);
  const turnStartedAt = Date.parse(health.turnStartedAt);
  const lastProgressAt = Date.parse(health.lastProgressAt);
  const parts: string[] = [];
  if (Number.isFinite(detectedAt) && Number.isFinite(turnStartedAt) && detectedAt > turnStartedAt) {
    parts.push(`Elapsed ${formatDuration(detectedAt - turnStartedAt)}`);
  }
  if (Number.isFinite(detectedAt) && Number.isFinite(lastProgressAt) && detectedAt > lastProgressAt) {
    parts.push(`inactive ${formatDuration(detectedAt - lastProgressAt)}`);
  }
  return parts.join(" · ");
}

/**
 * The turn-health card (agentCard body `turn_health`) on the shared card
 * frame: the quiet card (Restart / Keep waiting, Codex's nudge and retry),
 * "Still waiting on you", and Cursor's Resume for an interrupted turn. The
 * buttons are the event's `supportedActions`, nothing else. A click shows its
 * in-progress label at once (`runTurnRecoveryClick`, which outlives a
 * remount); the chat's `turn_recovery` progress then drives the card, and an
 * action that went through turns the card into its receipt.
 */
export function TurnHealthCard({
  card,
  cardKey,
  sessionId,
  turnEnded,
  timing,
  onRecover,
}: {
  card: TurnHealthCardRenderEvent;
  /** The row key: where this card's click state is kept. */
  cardKey: string;
  sessionId: string | null | undefined;
  /** A quiet card's turn is over: its actions no longer apply. */
  turnEnded: boolean;
  /** `turnHealthTiming` for a quiet card. */
  timing: string;
  onRecover?: (args: AgentChatRecoverTurnArgs) => Promise<AgentChatRecoverTurnResult>;
}) {
  const health = card.health;
  const provider = health.provider || "codex";
  const agent = providerDisplayLabel(provider, "The agent");
  const targetSessionId = (health.type === "turn_health" ? health.sourceSessionId?.trim() : "") || sessionId?.trim() || "";
  // A failed Resume is offered again with a new `at`; its error stays until a new card.
  const healthKey = health.type === "turn_health" ? health.detectedAt : `resumable:${card.turnId}`;
  const inputs = useSyncExternalStore(subscribeClosingPendingInputs, peekClosingPendingInputs, peekClosingPendingInputs);
  const storedClick = turnRecoveryClick(inputs, targetSessionId, cardKey);
  const click = storedClick?.healthKey === healthKey ? storedClick : null;
  const recovery = card.recovery;
  const busyAction = click && click.settledAtMs == null
    ? click.action
    : recovery?.state === "recovering" ? recovery.action : null;
  const errorText = click?.errorMessage ?? (recovery?.state === "failed" ? recovery.message : null);
  const waitingOnYou = health.type === "turn_health" && health.reason === "waiting_on_input" && health.supportedActions.length === 0;
  // The host withdraws a Resume offer the moment the resume takes the chat;
  // the action under way keeps its busy button until it settles.
  const actionsLive = (health.supportedActions.length > 0 || busyAction != null)
    && !(health.type === "turn_health" && turnEnded && busyAction == null);

  const recover = useCallback((action: AgentChatTurnRecoveryAction) => {
    if (!targetSessionId || !onRecover) return;
    void runTurnRecoveryClick(
      { sessionId: targetSessionId, cardKey, turnId: card.turnId, action, healthKey },
      () => onRecover({ sessionId: targetSessionId, turnId: card.turnId, action }),
      (error) => plainErrorText(error, `${BRAND.NAME} couldn't reach ${agent}.`),
    );
  }, [agent, card.turnId, cardKey, healthKey, onRecover, targetSessionId]);

  const logo = <ProviderLogo family={provider} size={12} />;
  if (recovery?.state === "recovered" && !busyAction) {
    return (
      <div className="w-full max-w-[var(--chat-content-width,52rem)]" data-testid="turn-health-receipt">
        <CardReceipt
          testId="turn-health-receipt-line"
          logo={logo}
          state="done"
          name={receiptLabel(recovery.action, agent)}
          sub={recovery.message}
        />
      </div>
    );
  }

  const actions: CardAction[] = ACTION_ORDER
    .filter((action) => health.supportedActions.includes(action) || action === busyAction)
    .map((action) => ({
      id: action,
      ...actionLabels(action, agent),
      tone: ACTION_TONE[action],
      onClick: () => recover(action),
      testId: `turn-health-action-${action}`,
    }));
  const cantAct = !targetSessionId || !onRecover;
  const detail = health.type === "turn_health" ? health.message : AGENT_CARD_LABELS.resumeDetail;
  const note = waitingOnYou
    ? (detail.trim() ? null : AGENT_CARD_LABELS.healthWaitingOnYouDetail)
    // A Restart stops the turn first: not "ended" while it runs.
    : health.type === "turn_health" && turnEnded && health.supportedActions.length > 0 && busyAction == null && !recovery
      ? AGENT_CARD_LABELS.healthTurnEnded
      : actionsLive && cantAct
        ? "This chat can't send recovery actions from here."
        : null;
  const tile = health.type === "turn_resumable"
    ? <ArrowClockwise size={17} weight="bold" />
    : waitingOnYou ? <BellRinging size={17} weight="duotone" /> : <Hourglass size={17} weight="duotone" />;
  const status = busyAction && recovery?.state === "recovering" ? recovery.message : null;

  return (
    <div className="w-full max-w-[var(--chat-content-width,52rem)]" data-testid="turn-health-card" data-phase={busyAction ? "busy" : errorText ? "failed" : "open"}>
      <AgentCardFrame
        askerFamily={provider}
        askerName={agent}
        headline={headlineFor(card, agent)}
        tile={tile}
        accent={health.type === "turn_resumable" ? "#38bdf8" : "#f59e0b"}
        responding={busyAction != null}
        testId={`turn-health-${health.type === "turn_resumable" ? "resume" : "quiet"}`}
        className="ade-acf-inline"
      >
        <p className="ade-acf-detail">{detail}</p>
        {health.type === "turn_health" && health.automaticRecoveryAttempted ? (
          // Only on cards from older brains, which restarted Codex once on their own.
          <p className="ade-icc-reason ade-acf-note">{BRAND.NAME} already tried one automatic restart. It will not restart again without you.</p>
        ) : null}
        {note ? <p className="ade-icc-reason ade-acf-note">{note}</p> : null}
        {errorText ? <CardError id={`turn-health-error-${card.turnId}`} message={errorText} /> : null}
        {actions.length && actionsLive ? (
          <CardActionRow
            actions={actions}
            busyId={busyAction}
            disabled={cantAct}
            lead={<CardStatus text={status ?? (timing || null)} testId="turn-health-status" />}
          />
        ) : timing ? (
          <CardStatus text={timing} />
        ) : null}
      </AgentCardFrame>
    </div>
  );
}
