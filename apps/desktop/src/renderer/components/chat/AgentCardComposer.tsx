import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { AgentChatApprovalDecision, OpenProjectBinding, PendingInputRequest } from "../../../shared/types";
import { AGENT_CARD_LABELS, type AgentCardV1 } from "../../../shared/agentCard";
import { mcpCatalogueEntry } from "../../../shared/mcpCatalogue";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { redactCommandLine } from "../../../shared/secretRedaction";
import { openUrlInAdeBrowser } from "../../lib/openExternal";
import { mcpCatalogueBrand } from "../settings/mcp/mcpCatalogueBrand";
import { ApprovalText } from "./ApprovalText";
import {
  AgentCardFrame,
  CardActionRow,
  CardError,
  CardLinkAction,
  cardEscapeHandler,
  type CardAction,
} from "./composerCardParts";

/**
 * An agent's ask in the composer's place, drawn from its agentCard
 * descriptor (`shared/agentCard.ts`): an MCP server's sign-in link or an MCP
 * approval. The frame says who asks; the body names what the answer does.
 *
 * A click changes the card at once: the clicked button shows its spinner and
 * in-progress words and the others disable (`CardActionRow`). Most answers
 * close the card at 0 ms (`closingPendingInputs.ts`) and the transcript
 * receipt carries on from there; a failed answer reopens the card with the
 * reason on it (`CardError`).
 */
export function AgentCardComposer({
  request,
  card,
  chatProvider,
  runtimePin,
  responding,
  error,
  onAnswer,
}: {
  request: PendingInputRequest;
  card: AgentCardV1;
  chatProvider?: string | null;
  runtimePin?: OpenProjectBinding | null;
  responding: boolean;
  error: string | null;
  onAnswer: (decision: AgentChatApprovalDecision) => void;
}) {
  const itemId = request.itemId ?? request.requestId;
  const [clicked, setClicked] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [opening, setOpening] = useState(false);
  // A new card (or an answer that failed and reopened it) starts fresh.
  useEffect(() => {
    setClicked(null);
    setOpened(false);
    setOpening(false);
  }, [itemId]);
  useEffect(() => {
    if (error) setClicked(null);
  }, [error]);

  const busyId = opening ? "open" : clicked;
  const answer = useCallback((id: string, decision: AgentChatApprovalDecision) => {
    if (busyId) return;
    setClicked(id);
    onAnswer(decision);
  }, [busyId, onAnswer]);
  const decline = useCallback(() => answer("decline", "decline"), [answer]);

  const askerFamily = cardAskerFamily(request.source, chatProvider);
  const askerName = providerDisplayName(askerFamily);
  const serverName = card.asker?.serverName ?? null;
  const via = [request.subagent?.name, serverName].filter((name): name is string => Boolean(name));
  const catalogue = mcpCatalogueEntry(serverName);
  const brand = catalogue ? (() => {
    const look = mcpCatalogueBrand(catalogue);
    return { accent: look.accent, inkDark: look.inkDark, banner: look.banner, mark: look.logo.mark };
  })() : null;
  const onKeyDown = cardEscapeHandler({ responding: busyId != null, onDecline: decline });

  let body: ReactNode = null;
  if (card.body.kind === "link") {
    const link = card.body;
    const open = () => {
      // The browser opens beside the chat (Work's tools pane) or in the
      // system browser; never by taking the person off this chat.
      setOpening(true);
      openUrlInAdeBrowser(link.url, { runtimePin: runtimePin ?? null, keepChatVisible: true });
      setOpened(true);
      // The open is a local hand-off with no answer to wait for: one frame of
      // "Opening…" shows the click landed.
      requestAnimationFrame(() => setOpening(false));
    };
    body = (
      <CardLinkAction
        url={link.url}
        host={link.host}
        openable={link.openable}
        opened={opened}
        retriesOnAccept={link.retriesOnAccept}
        busyId={busyId}
        onOpen={open}
        onContinue={() => answer("accept", "accept")}
        onDecline={decline}
        labels={{
          open: AGENT_CARD_LABELS.linkOpen(link.host),
          opening: AGENT_CARD_LABELS.linkOpening,
          continue: AGENT_CARD_LABELS.linkContinue,
          sending: AGENT_CARD_LABELS.sending,
          openAgain: AGENT_CARD_LABELS.linkOpenAgain,
          copy: AGENT_CARD_LABELS.linkCopy,
          notNow: AGENT_CARD_LABELS.notNow,
          notOpenable: AGENT_CARD_LABELS.linkNotOpenable,
          retriesOnAccept: AGENT_CARD_LABELS.linkRetriesOnAccept,
        }}
      />
    );
  } else if (card.body.kind === "approve") {
    const approve = card.body;
    const actions: CardAction[] = [
      { id: "decline", label: AGENT_CARD_LABELS.deny, busyLabel: AGENT_CARD_LABELS.sending, tone: "quiet", onClick: decline, testId: "agent-card-deny" },
      ...(approve.allowForChat
        ? [{
            id: "accept_for_session",
            label: approve.allowForChat.label,
            busyLabel: AGENT_CARD_LABELS.sending,
            tone: "secondary" as const,
            onClick: () => answer("accept_for_session", "accept_for_session"),
            testId: "agent-card-allow-for-chat",
          }]
        : []),
      { id: "accept", label: AGENT_CARD_LABELS.allow, busyLabel: AGENT_CARD_LABELS.sending, tone: "primary", onClick: () => answer("accept", "accept"), testId: "agent-card-allow", autoFocus: true },
    ];
    body = (
      <>
        {approve.subject?.verbatim ? (
          // Masked, with each character a screen would not draw named, as
          // every approval shows what it runs.
          <div data-testid="agent-card-subject">
            <ApprovalText text={redactCommandLine(approve.subject.verbatim)} className="ade-acf-subject" />
          </div>
        ) : null}
        <CardActionRow actions={actions} busyId={busyId} />
        {request.subagent && approve.allowForChat ? (
          <p className="ade-icc-reason ade-acf-note">
            {approve.allowForChat.label} covers this whole chat: the main agent and all its subagents.
          </p>
        ) : null}
      </>
    );
  }

  return (
    <AgentCardFrame
      askerFamily={askerFamily}
      askerName={askerName}
      via={via}
      headline={card.headline}
      brand={brand}
      onDecline={decline}
      responding={busyId != null || responding}
      onKeyDown={onKeyDown}
      testId={`agent-card-${card.body.kind}`}
    >
      {card.detail ? (
        <div className="ade-acf-detail" data-testid="agent-card-detail">
          <ApprovalText as="div" text={redactCommandLine(card.detail)} />
        </div>
      ) : null}
      {body}
      {error ? <CardError id="agent-card-error" message={error} /> : null}
    </AgentCardFrame>
  );
}
