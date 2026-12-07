import { useSyncExternalStore, type ReactNode } from "react";
import { Check, Circle, PaperPlaneTilt, XCircle } from "@phosphor-icons/react";
import type { AgentChatEvent } from "../../../shared/types";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { cn } from "../ui/cn";
import { ProviderLogo } from "../shared/ProviderLogos";
import { CHAT_CARD_TITLE_TEXT, ChatCard } from "./chatCardPrimitives";
import { ChatStatusGlyph } from "./chatStatusVisuals";
import {
  cardAnswerPhase,
  peekClosingPendingInputs,
  subscribeClosingPendingInputs,
} from "./closingPendingInputs";

type PendingInputResolution = Extract<AgentChatEvent, { type: "pending_input_resolved" }>["resolution"];

/** Where one card's answer is (null when nobody answered it from here), live. */
export function useCardAnswerPhase(sessionId: string | null | undefined, itemId: string | null | undefined) {
  const inputs = useSyncExternalStore(subscribeClosingPendingInputs, peekClosingPendingInputs, peekClosingPendingInputs);
  return cardAnswerPhase(inputs, sessionId, itemId);
}

const LABEL_CLASS = "inline-flex min-w-0 items-center gap-1.5 font-mono text-[length:calc(var(--chat-font-size)*10/14)]";

/**
 * A card's line in the transcript, live: waiting on you → sending → sent →
 * `<agent>` continuing → the card's outcome. It reads the same answer state
 * the composer writes (`closingPendingInputs.ts`), so the click shows here on
 * the same frame the card closes.
 */
export function CardAnswerReceiptLabel({
  sessionId,
  itemId,
  agentName,
  resolution,
  resolved,
  resolvedLabel,
  waitingLabel,
  headline,
}: {
  sessionId: string | null | undefined;
  itemId: string;
  agentName: string;
  /** The host's record of the outcome, once it arrived. */
  resolution: PendingInputResolution | null;
  /** The card is closed on the host. */
  resolved: boolean;
  /** The outcome in this card's words ("Accepted", "Plan approved"). */
  resolvedLabel: string;
  waitingLabel: string;
  /** What the card asks (agentCard's headline), after the waiting label. */
  headline?: string | null;
}) {
  const phase = useCardAnswerPhase(sessionId, itemId);
  // A decline or a cancel is final as soon as the host says so; an accept
  // stays live until the agent's turn after it ends.
  const final = resolution === "declined" || resolution === "cancelled";

  let content: ReactNode;
  if (phase === "failed" && !resolved) {
    content = (
      <span className={cn(LABEL_CLASS, "text-red-300/75")}>
        <XCircle size={12} weight="bold" />
        {AGENT_CARD_LABELS.receiptFailed}
      </span>
    );
  } else if ((phase === "sending" || phase === "sent") && !final) {
    content = (
      <span className={cn(LABEL_CLASS, "text-fg/60")}>
        {phase === "sending"
          ? <ChatStatusGlyph status="working" size={11} animate={false} />
          : <PaperPlaneTilt size={12} weight="bold" className="text-emerald-300/70" />}
        {phase === "sending" ? AGENT_CARD_LABELS.sending : AGENT_CARD_LABELS.receiptSent}
      </span>
    );
  } else if (phase === "continuing" && !final) {
    content = (
      <span className={cn(LABEL_CLASS, "text-emerald-300/75")}>
        <ChatStatusGlyph status="working" size={11} />
        {AGENT_CARD_LABELS.receiptContinuing(agentName)}
      </span>
    );
  } else if (resolved) {
    content = (
      <span
        className={cn(
          LABEL_CLASS,
          "font-medium",
          resolution === "accepted" ? "text-emerald-300/70" : resolution === "declined" ? "text-red-300/70" : "text-fg/45",
        )}
      >
        {resolution === "accepted" ? (
          <Check size={12} weight="bold" />
        ) : resolution === "declined" ? (
          <XCircle size={12} weight="bold" />
        ) : (
          <Circle size={12} weight="bold" />
        )}
        {resolvedLabel}
      </span>
    );
  } else {
    content = (
      <span className={cn(LABEL_CLASS, "text-fg/50")}>
        <ChatStatusGlyph status="waiting" size={11} />
        <span className="flex-none">{waitingLabel}</span>
        {headline ? <span className="min-w-0 truncate font-sans text-fg/72">{headline}</span> : null}
      </span>
    );
  }
  return (
    <span role="status" aria-live="polite" className="flex min-w-0 items-center" data-testid="card-answer-receipt" data-phase={phase ?? (resolved ? resolution ?? "cancelled" : "waiting")}>
      {content}
    </span>
  );
}

/**
 * A provider card's one row in the transcript, in the line look every card
 * receipt shares (`CardReceipt`): the asker's logo, what the card asked
 * (agentCard's headline), and the live state on the right, from "Waiting on
 * you" through Sent and "`<agent>` continuing" to the outcome. `children`
 * holds what the record keeps under the row (a plan's text).
 */
export function AgentCardReceipt({
  sessionId,
  itemId,
  family,
  agentName,
  headline,
  via,
  resolution,
  resolved,
  resolvedLabel,
  waitingLabel = AGENT_CARD_LABELS.receiptWaiting,
  children,
}: {
  sessionId: string | null | undefined;
  itemId: string;
  family: string;
  agentName: string;
  headline: string;
  /** The subagent or MCP server the ask came through. */
  via?: readonly string[];
  resolution: PendingInputResolution | null;
  resolved: boolean;
  resolvedLabel: string;
  waitingLabel?: string;
  children?: ReactNode;
}) {
  return (
    <ChatCard skin="line" data-testid="agent-card-receipt">
      <div className="flex min-w-0 items-center gap-2 py-0.5">
        <span className="inline-flex h-4 w-4 flex-none items-center justify-center" aria-hidden>
          <ProviderLogo family={family} size={11} />
        </span>
        <span className={cn("min-w-0 flex-1 truncate font-sans font-semibold tracking-[-0.005em] text-fg/85", CHAT_CARD_TITLE_TEXT)} title={headline}>
          {via?.length ? <span className="font-normal text-fg/55">{via.join(" · ")} · </span> : null}
          {headline}
        </span>
        <CardAnswerReceiptLabel
          sessionId={sessionId}
          itemId={itemId}
          agentName={agentName}
          resolution={resolution}
          resolved={resolved}
          resolvedLabel={resolvedLabel}
          waitingLabel={waitingLabel}
        />
      </div>
      {children}
    </ChatCard>
  );
}
