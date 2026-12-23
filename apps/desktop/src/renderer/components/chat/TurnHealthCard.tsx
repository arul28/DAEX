import { useCallback, useState, useSyncExternalStore, type CSSProperties } from "react";
import { DotsThree, SpinnerGap } from "@phosphor-icons/react";
import { NEUTRAL_CHAT_ACCENT, providerChatAccent, readableAccentOnAgentCard } from "./chatSurfaceTheme";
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
import { CardReceipt } from "./composerCardParts";
import { InlineErrorNotice } from "../ui/notice/InlineErrorNotice";
import "./turnHealthCard.css";

/**
 * Which buttons sit in the row, in order (secondary first, the main one last),
 * and which go behind "More". Which ones appear at all is `supportedActions`.
 */
const ROW_ACTIONS: readonly AgentChatTurnRecoveryAction[] = ["wait", "restart_resume", "resume_turn"];
const MORE_ACTIONS: readonly AgentChatTurnRecoveryAction[] = ["nudge", "retry_same_runtime"];
const PRIMARY_ACTIONS: ReadonlySet<AgentChatTurnRecoveryAction> = new Set(["restart_resume", "resume_turn"]);

function actionLabels(action: AgentChatTurnRecoveryAction): { label: string; busyLabel: string } {
  switch (action) {
    case "resume_turn":
      return { label: AGENT_CARD_LABELS.healthResume, busyLabel: AGENT_CARD_LABELS.healthResuming };
    case "restart_resume":
      return { label: AGENT_CARD_LABELS.healthRestartShort, busyLabel: AGENT_CARD_LABELS.restarting };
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

/** Whole minutes the turn had been silent when the card went up (at least 1). */
function silentMinutes(card: TurnHealthCardRenderEvent): number {
  if (card.health.type !== "turn_health") return 1;
  const ms = Date.parse(card.health.detectedAt) - Date.parse(card.health.lastProgressAt);
  return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 60_000)) : 1;
}

/** What happened, in a few words: the card's whole message. */
export function turnHealthSummary(card: TurnHealthCardRenderEvent): string {
  const health = card.health;
  if (health.type === "turn_resumable") {
    if (health.reason === "stopped") return AGENT_CARD_LABELS.resumeStoppedShort;
    if (health.reason === "failed") return AGENT_CARD_LABELS.resumeFailedShort;
    return AGENT_CARD_LABELS.resumeWorkerExitShort;
  }
  const minutes = silentMinutes(card);
  if (health.reason === "waiting_on_approval" || health.reason === "waiting_on_input") return AGENT_CARD_LABELS.healthStuckWaitingShort;
  if (health.providerRetry) {
    const agent = providerDisplayLabel(health.provider, "The agent");
    return health.providerRetry.cause === "silent"
      ? AGENT_CARD_LABELS.healthRetryingSilentShort(agent)
      : AGENT_CARD_LABELS.healthRetryingErrorShort(agent);
  }
  if (health.reason === "runtime_state_unknown") return AGENT_CARD_LABELS.healthNotRespondingShort(minutes);
  if (health.reason === "no_progress") return AGENT_CARD_LABELS.healthQuietShort(minutes);
  return AGENT_CARD_LABELS.healthNoReplyShort(minutes);
}

/**
 * The turn-health card (agentCard body `turn_health`): one compact row with
 * the provider's logo, the model, what happened in a few words, and the
 * buttons. It covers the quiet card (Keep waiting / Restart, plus Codex's
 * nudge and retry under More) and Cursor's Resume for an interrupted turn.
 * The buttons are the event's `supportedActions`, nothing else. A click
 * shows its in-progress label at once (`runTurnRecoveryClick`, which outlives
 * a remount); the chat's `turn_recovery` progress then drives the card, a
 * failure shows under the row, and an action that went through turns the card
 * into its receipt.
 */
export function TurnHealthCard({
  card,
  cardKey,
  sessionId,
  turnEnded,
  modelLabel,
  onRecover,
}: {
  card: TurnHealthCardRenderEvent;
  /** The row key: where this card's click state is kept. */
  cardKey: string;
  sessionId: string | null | undefined;
  /** A quiet card's turn is over: its actions no longer apply. */
  turnEnded: boolean;
  /** The turn's model ("Composer 2.5"); the provider's name when unknown. */
  modelLabel?: string | null;
  onRecover?: (args: AgentChatRecoverTurnArgs) => Promise<AgentChatRecoverTurnResult>;
}) {
  const health = card.health;
  const provider = health.provider || "codex";
  const agent = providerDisplayLabel(provider, "The agent");
  const targetSessionId = (health.type === "turn_health" ? health.sourceSessionId?.trim() : "") || sessionId?.trim() || "";
  const mirrored = Boolean(targetSessionId && targetSessionId !== sessionId?.trim());
  const label = mirrored ? `Child chat · ${agent}` : modelLabel || agent;
  // A failed Resume is offered again with a new `at`; its error stays until a new card.
  const healthKey = health.type === "turn_health" ? health.detectedAt : `resumable:${card.turnId}`;
  const inputs = useSyncExternalStore(subscribeClosingPendingInputs, peekClosingPendingInputs, peekClosingPendingInputs);
  const [moreOpen, setMoreOpen] = useState(false);
  const storedClick = turnRecoveryClick(inputs, targetSessionId, cardKey);
  const click = storedClick?.healthKey === healthKey ? storedClick : null;
  const recovery = card.recovery;
  const busyAction = click?.stale ? null : click && click.settledAtMs == null
    ? click.action
    : recovery?.state === "recovering" ? recovery.action : null;
  const errorText = click?.stale ? null : click?.errorMessage ?? (recovery?.state === "failed" ? recovery.message : null);
  // The host withdraws a Resume offer the moment the resume takes the chat;
  // the action under way keeps its busy button until it settles.
  // A quiet card's turn is over (a failed Restart may have stopped it): its
  // actions no longer apply, though a failure still says why.
  const ended = click?.stale || (health.type === "turn_health" && (mirrored || (turnEnded && !busyAction)));
  const actionsLive = (health.supportedActions.length > 0 || busyAction != null) && !ended;

  const recover = useCallback((action: AgentChatTurnRecoveryAction) => {
    if (!targetSessionId || !onRecover || ended || busyAction) return;
    void runTurnRecoveryClick(
      { sessionId: targetSessionId, cardKey, turnId: card.turnId, action, healthKey },
      () => onRecover({ sessionId: targetSessionId, provider, turnId: card.turnId, action }),
      (error) => plainErrorText(error, `${BRAND.NAME} couldn't reach ${agent}.`),
    );
  }, [agent, busyAction, card.turnId, cardKey, ended, healthKey, onRecover, provider, targetSessionId]);

  if (recovery?.state === "recovered" && !busyAction) {
    return (
      <div className="w-full max-w-[var(--chat-content-width,52rem)]" data-testid="turn-health-receipt">
        <CardReceipt
          testId="turn-health-receipt-line"
          logo={<ProviderLogo family={provider} size={12} />}
          state="done"
          name={recovery.automatic && recovery.action === "wait" ? `${label} · Quiet notice closed` : receiptLabel(recovery.action, agent)}
          sub={recovery.message}
        />
      </div>
    );
  }

  const offered = (action: AgentChatTurnRecoveryAction) => health.supportedActions.includes(action) || action === busyAction;
  const rowActions = actionsLive ? ROW_ACTIONS.filter(offered) : [];
  const moreActions = actionsLive ? MORE_ACTIONS.filter(offered) : [];
  const cantAct = !targetSessionId || !onRecover;
  const locked = cantAct || busyAction != null;
  const readable = readableAccentOnAgentCard(providerChatAccent(provider) ?? NEUTRAL_CHAT_ACCENT);
  const note = mirrored ? "Open the child chat to check this turn." : ended
    ? AGENT_CARD_LABELS.healthTurnEnded
    : actionsLive && cantAct ? "This chat can't send recovery actions from here." : null;

  const button = (action: AgentChatTurnRecoveryAction) => {
    const { label, busyLabel } = actionLabels(action);
    const busy = busyAction === action;
    return (
      <button
        key={action}
        type="button"
        className={PRIMARY_ACTIONS.has(action) ? "ade-thc-btn ade-thc-btn-primary" : "ade-thc-btn"}
        disabled={locked}
        aria-busy={busy || undefined}
        data-testid={`turn-health-action-${action}`}
        onClick={() => recover(action)}
      >
        {busy ? <SpinnerGap size={12} weight="bold" className="motion-safe:animate-spin" /> : null}
        {busy ? busyLabel : label}
      </button>
    );
  };

  return (
    <div
      className="ade-thc"
      role="group"
      aria-label={`${label}: ${turnHealthSummary(card)}`}
      data-testid="turn-health-card"
      data-kind={health.type === "turn_resumable" ? "resume" : "quiet"}
      data-phase={busyAction ? "busy" : errorText ? "failed" : "open"}
      style={{ "--thc-fill": readable.fill, "--thc-ink": readable.ink } as CSSProperties}
    >
      <div className="ade-thc-row">
        <span className="ade-thc-logo" aria-hidden><ProviderLogo family={provider} size={16} /></span>
        <span className="ade-thc-text">
          <span className="ade-thc-model">{label}</span>
          <span className="ade-thc-what">{turnHealthSummary(card)}</span>
        </span>
        {rowActions.length || moreActions.length ? (
          <span className="ade-thc-actions">
            {moreActions.length ? (
              <button
                type="button"
                className="ade-thc-icon"
                aria-label="More actions"
                aria-expanded={moreOpen}
                title="More actions"
                disabled={locked}
                onClick={() => setMoreOpen((open) => !open)}
              >
                <DotsThree size={16} weight="bold" />
              </button>
            ) : null}
            {rowActions.map(button)}
          </span>
        ) : null}
      </div>
      {(moreOpen || (busyAction != null && moreActions.includes(busyAction))) && moreActions.length
        ? <div className="ade-thc-more">{moreActions.map(button)}</div>
        : null}
      {errorText ? (
        <div className="ade-thc-note">
          <InlineErrorNotice id={`turn-health-recovery-${card.turnId}`} message={errorText} />
        </div>
      ) : null}
      {note ? <div className="ade-thc-note">{note}</div> : null}
    </div>
  );
}
