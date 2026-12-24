import { useEffect, useState } from "react";
import type { PendingInputSubagent } from "../../../shared/types";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { memoWithLatestHandlers } from "../../lib/stableIdentity";
import { ChatMarkdown } from "./chatMarkdown";
import { PromptCard, PromptCardChip, usePromptCardAsker } from "./PromptCard";
import {
  CardActionRow,
  CardError,
  CardStatus,
  cardEscapeHandler,
  type CardAction,
  useCardAsker,
} from "./composerCardParts";

/* ── Types ── */

interface ChatProposedPlanCardProps {
  source: string;
  /** The chat's provider, for the asker's logo when the card's source is DAEX's own. */
  chatProvider?: string | null;
  subagent?: PendingInputSubagent | null;
  description: string | null;
  question: string | null;
  disabled: boolean;
  /** Resolves false when the answer did not go out: the buttons come back. */
  onApprove: () => void | Promise<boolean | void>;
  onReject: () => void | Promise<boolean | void>;
  onCancel?: () => void;
  onImplementInNewChat?: () => void;
  planHandoffResponding?: boolean;
  planHandoffError?: string | null;
  /** The decision that failed on a previous optimistic close, so Retry repeats it. */
  failedPlanAction?: "accept" | "decline" | "cancel" | "new_chat" | null;
}

type PlanActionId = "accept" | "decline" | "new_chat";

/* ── Component ── */

/**
 * The plan card on the agent card frame (agentCard's `plan` body): who
 * planned it, "Plan ready for review", the plan itself (whole, scrolling in
 * place so the buttons never leave the screen), then Implement, Keep
 * planning, and, when the plan can move to a chat of its own, Implement in a
 * new chat. The clicked button shows its in-progress words at once.
 */
function ProposedPlanCard({
  source,
  chatProvider,
  subagent,
  description,
  question,
  disabled,
  onApprove,
  onReject,
  onCancel,
  onImplementInNewChat,
  planHandoffResponding = false,
  planHandoffError = null,
  failedPlanAction = null,
}: ChatProposedPlanCardProps) {
  const { copy, copied } = useCopyToClipboard();
  const [clicked, setClicked] = useState<PlanActionId | null>(null);
  // A failed answer reopens the card with the reason: the buttons come back.
  useEffect(() => {
    if (planHandoffError) setClicked(null);
  }, [planHandoffError]);
  const busyId = planHandoffResponding ? "new_chat" : clicked;
  const locked = disabled || busyId != null;

  const run = (id: PlanActionId, action: (() => void | Promise<boolean | void>) | undefined) => {
    if (locked || !action) return;
    setClicked(id);
    const release = () => setClicked((current) => (current === id ? null : current));
    let sent: ReturnType<typeof action>;
    try {
      sent = action();
    } catch {
      release();
      return;
    }
    void Promise.resolve(sent).then((result) => { if (result === false) release(); }, release);
  };
  const keepPlanning = () => run("decline", onReject);

  const bodyText = description?.trim() || question?.trim() || "The agent has prepared a plan.";
  const { family } = useCardAsker(source, chatProvider);
  const asker = usePromptCardAsker(family);
  const retry = failedPlanAction === "accept"
    ? onApprove
    : failedPlanAction === "decline"
      ? onReject
      : failedPlanAction === "cancel"
        ? onCancel ?? onReject
        : failedPlanAction === "new_chat"
          ? onImplementInNewChat
          : undefined;

  const actions: CardAction[] = [
    {
      id: "accept",
      label: AGENT_CARD_LABELS.planImplement,
      busyLabel: AGENT_CARD_LABELS.sending,
      tone: "primary",
      onClick: () => run("accept", onApprove),
      testId: "plan-card-implement",
    },
    ...(onImplementInNewChat
      ? [{
          id: "new_chat",
          label: "Implement in a new chat",
          busyLabel: "Starting a new chat…",
          tone: "secondary" as const,
          onClick: () => run("new_chat", onImplementInNewChat),
          testId: "plan-card-new-chat",
        }]
      : []),
    {
      id: "decline",
      label: AGENT_CARD_LABELS.planKeepPlanning,
      busyLabel: AGENT_CARD_LABELS.sending,
      tone: "secondary",
      onClick: keepPlanning,
      testId: "plan-card-keep-planning",
    },
  ];

  return (
    <PromptCard
      testId="agent-card-plan"
      label={AGENT_CARD_LABELS.planHeadline}
      asker={asker}
      verb="made a plan"
      question={AGENT_CARD_LABELS.planHeadline}
      chips={subagent?.name ? <PromptCardChip title={subagent.name}>{subagent.name}</PromptCardChip> : null}
      onClose={keepPlanning}
      closeLabel="Keep planning (Esc)"
      closeTestId="agent-card-plan-close"
      closeDisabled={locked}
      onKeyDown={cardEscapeHandler({ responding: locked, onDecline: keepPlanning })}
    >
      {/* Not a clamp: the plan text is whole and nothing is hidden behind a
          disclosure. The card is pinned above the composer, outside the
          transcript's scroller, so an unbounded body would push Implement /
          Keep planning off the screen; a long plan scrolls in place. */}
      <div
        data-testid="plan-card-body"
        className="ade-pc-plan"
      >
        <ChatMarkdown tone="neutral">{bodyText}</ChatMarkdown>
      </div>
      {/* Copy is local: it stays usable while the decisions are locked. */}
      <CardActionRow
        actions={actions}
        busyId={busyId}
        disabled={disabled}
        trail={(
          <>
            <CardStatus text={planHandoffResponding ? "Starting implementation in a new chat…" : null} />
            <button type="button" className="ade-pc-btn" data-kind="quiet" data-testid="plan-card-copy" onClick={() => void copy(bodyText)}>
              {copied ? "Copied" : "Copy plan"}
            </button>
          </>
        )}
      />
      {planHandoffError ? (
        <>
          <CardError
            id="plan-handoff-error"
            message={failedPlanAction === "new_chat"
              ? `Couldn't start implementation in a new chat. ${planHandoffError}`
              : `Couldn't send your plan decision. ${planHandoffError}`}
          />
          {retry ? (
            <CardActionRow
              actions={[{ id: "retry", label: "Retry", tone: "quiet", onClick: () => retry(), testId: "plan-card-retry" }]}
              busyId={null}
              disabled={locked}
            />
          ) : null}
        </>
      ) : null}
    </PromptCard>
  );
}

/**
 * The composer rebuilds the decision handlers on every render, and it renders
 * on every key while a card waits. A named function above, not an inline one:
 * React Compiler skips a function expression passed to this wrapper.
 */
const ChatProposedPlanCard = memoWithLatestHandlers(ProposedPlanCard);

export { ChatProposedPlanCard };
export type { ChatProposedPlanCardProps };
