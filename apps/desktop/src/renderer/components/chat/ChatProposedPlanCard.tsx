import React, { useEffect, useState } from "react";
import { CheckCircle, ListChecks } from "@phosphor-icons/react";
import type { PendingInputSubagent } from "../../../shared/types";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ChatMarkdown } from "./chatMarkdown";
import {
  AgentCardFrame,
  CardActionRow,
  CardError,
  CardStatus,
  cardEscapeHandler,
  type CardAction,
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
const ChatProposedPlanCard = React.memo(function ChatProposedPlanCard({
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
  const askerFamily = cardAskerFamily(source, chatProvider);
  const askerName = providerDisplayName(askerFamily);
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
      id: "decline",
      label: AGENT_CARD_LABELS.planKeepPlanning,
      busyLabel: AGENT_CARD_LABELS.sending,
      tone: "secondary",
      onClick: keepPlanning,
      testId: "plan-card-keep-planning",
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
      id: "accept",
      label: AGENT_CARD_LABELS.planImplement,
      busyLabel: AGENT_CARD_LABELS.sending,
      tone: "primary",
      onClick: () => run("accept", onApprove),
      testId: "plan-card-implement",
      icon: <CheckCircle size={12} weight="bold" />,
    },
  ];

  return (
    <AgentCardFrame
      askerFamily={askerFamily}
      askerName={askerName}
      via={subagent?.name ? [subagent.name] : undefined}
      headline={AGENT_CARD_LABELS.planHeadline}
      tile={<ListChecks size={17} weight="duotone" />}
      onDecline={keepPlanning}
      responding={locked}
      onKeyDown={cardEscapeHandler({ responding: locked, onDecline: keepPlanning })}
      testId="agent-card-plan"
    >
      {/* Not a clamp: the plan text is whole and nothing is hidden behind a
          disclosure. The card is pinned above the composer, outside the
          transcript's scroller, so an unbounded body would push Implement /
          Keep planning off the screen; a long plan scrolls in place. */}
      <div
        data-testid="plan-card-body"
        className="max-h-[min(52vh,560px)] overflow-y-auto rounded-lg border border-fg/[0.06] bg-black/15 px-3 py-2 text-[12px] leading-relaxed text-fg/75"
      >
        <ChatMarkdown tone="neutral">{bodyText}</ChatMarkdown>
      </div>
      {/* Copy is local: it stays usable while the decisions are locked. */}
      <CardActionRow
        actions={actions}
        busyId={busyId}
        disabled={disabled}
        lead={(
          <span className="ade-acf-host">
            <button
              type="button"
              className="ade-icc-link ade-icc-link-dim"
              data-testid="plan-card-copy"
              onClick={() => void copy(bodyText)}
            >
              {copied ? "Copied" : "Copy plan"}
            </button>
            <CardStatus text={planHandoffResponding ? "Starting implementation in a new chat…" : null} />
          </span>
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
    </AgentCardFrame>
  );
});

export { ChatProposedPlanCard };
export type { ChatProposedPlanCardProps };
