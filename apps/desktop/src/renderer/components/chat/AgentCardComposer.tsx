import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Trash } from "@phosphor-icons/react";
import type { AgentChatApprovalDecision, OpenProjectBinding, PendingInputRequest } from "../../../shared/types";
import { AGENT_CARD_LABELS, approvalKeyboardStart, stoppedWaitingText, type AgentCardV1 } from "../../../shared/agentCard";
import type { ApprovalAboutKind } from "../../../shared/approvalAbout";
import { readPendingInputTimeLimit } from "../../../shared/pendingInputTimeLimit";
import { readNativeInputCard } from "../../../shared/nativeInputCards";
import { mcpCatalogueEntry } from "../../../shared/mcpCatalogue";
import { PublishProjectCard } from "./PublishProjectCard";
import { useChatPaneScope } from "./agentChatApi";
import { redactCommandLine } from "../../../shared/secretRedaction";
import { openUrlInAdeBrowser } from "../../lib/openExternal";
import { ApprovalText } from "./ApprovalText";
import { approvalDescriptionText, approvalDetailIsRedundant, approvalRequestDetail, type ApprovalRequestDetail } from "./approvalRequestDetail";
import { agentCardColors, PromptCard, PromptCardChip, usePromptCardAsker } from "./PromptCard";
import { ApprovalArt, McpTile, PlugArt } from "./promptCardArt";
import { CardTimeLine, CardTimeNote, useCardTimeLimit } from "./CardTimeLimit";
import {
  CardActionRow,
  CardError,
  CardLinkAction,
  cardEscapeHandler,
  type CardAction,
  useCardAsker,
} from "./composerCardParts";

/** Each kind of ask has its own piece of the sky. A delete has the night above the clouds. */
const APPROVAL_SKY: Record<ApprovalAboutKind, string> = { command: "60% 78%", delete: "50% 0%", edit: "25% 84%", read: "10% 76%", folder: "85% 80%", web: "75% 86%", app: "40% 74%", screen: "95% 78%", agent: "50% 82%" };

/**
 * An agent's ask in the composer's place, drawn from its agentCard
 * descriptor (`shared/agentCard.ts`): an MCP server's sign-in link, a tool,
 * command or file approval from any provider, or an ask with no fields left
 * to answer. The frame says who asks; the body names what the answer does.
 *
 * A click changes the card at once: the clicked button shows its spinner and
 * in-progress words and the others disable (`CardActionRow`). Most answers
 * close the card at 0 ms (`closingPendingInputs.ts`) and the transcript
 * receipt carries on from there; a failed answer reopens the card with the
 * reason on it (`CardError`).
 */
/** The words of a name or a sentence, spaced, so one can be looked up in the other whole. */
function asWords(text: string): string {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").trim()} `;
}

export function AgentCardComposer(props: {
  request: PendingInputRequest;
  /** The chat, for its computer's clock (`hostClock.ts`). */
  sessionId?: string | null;
  /** Set once the agent stopped waiting: the card says so, and answers nothing any more. */
  timedOut?: TimedOutActions | null;
  card: AgentCardV1;
  chatProvider?: string | null;
  runtimePin?: OpenProjectBinding | null;
  responding: boolean;
  error: string | null;
  /** A Deny's reason from an answer that failed, so the retry keeps it. */
  restoredNote?: string | null;
  /**
   * `answers` carries a provider option the card picked (ACP's reject always,
   * Copilot's whole-site allow); `note` is a Deny's typed reason.
   */
  onAnswer: (decision: AgentChatApprovalDecision, answers?: Record<string, string[]>, note?: string | null) => void | Promise<boolean>;
}) {
  const nativeCard = readNativeInputCard(props.request);
  if (nativeCard?.kind === "project-publish") {
    return (
      <PublishProjectCard
        request={props.request}
        card={nativeCard.card}
        chatProvider={props.chatProvider}
        responding={props.responding}
        error={props.error}
        onAnswer={props.onAnswer}
      />
    );
  }
  return <AgentCardComposerBody {...props} />;
}

type TimedOutActions = { onRetry: () => void; onDismiss: () => void };

function AgentCardComposerBody({
  request,
  sessionId,
  timedOut,
  card,
  chatProvider,
  runtimePin,
  responding,
  error,
  restoredNote,
  onAnswer,
}: ComponentProps<typeof AgentCardComposer>) {
  const isGuest = useChatPaneScope()?.kind === "lane_share_guest";
  const itemId = request.itemId ?? request.requestId;
  const [clicked, setClicked] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [opening, setOpening] = useState(false);
  // A Deny's reason: kept while the card is up (Esc never wipes it).
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  // A new card (or an answer that failed and reopened it) starts fresh.
  useEffect(() => {
    setClicked(null);
    setOpened(false);
    setOpening(false);
    setNoteOpen(false);
    setNote("");
  }, [itemId]);
  useEffect(() => {
    if (error) setClicked(null);
  }, [error]);
  // A Deny that did not reach the agent comes back with its reason.
  useEffect(() => {
    if (!restoredNote?.trim()) return;
    setNote(restoredNote);
    setNoteOpen(true);
  }, [restoredNote, itemId]);

  const busyId = opening ? "open" : clicked;
  const answer = useCallback((id: string, decision: AgentChatApprovalDecision, answers?: Record<string, string[]>, typedNote?: string | null) => {
    if (busyId) return;
    setClicked(id);
    // An answer that did not go out (the card closed, or it failed without a
    // reason to show) gives the buttons back instead of spinning for ever.
    const release = () => setClicked((current) => (current === id ? null : current));
    let sent: ReturnType<typeof onAnswer>;
    try {
      sent = onAnswer(decision, answers, typedNote);
    } catch {
      release();
      return;
    }
    void Promise.resolve(sent).then((result) => { if (result === false) release(); }, release);
  }, [busyId, onAnswer]);
  const decline = useCallback(() => answer("decline", "decline"), [answer]);

  const { family, scoutName } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  const serverName = card.asker?.serverName ?? null;
  // The headline often names the server already, as a word of its own ("mail" is not in "send_gmail").
  const namesServer = serverName != null && asWords(card.headline).includes(asWords(serverName));
  const via = [request.subagent?.name, namesServer ? null : serverName].filter((name): name is string => Boolean(name));
  // An MCP server's sign-in plugs that app in; an approval shows what it is
  // about, read in one place for every provider (`approvalAbout.ts`).
  const about = card.body.kind === "approve" ? card.body.about ?? null : null;
  const deletes = about?.kind === "delete";
  // A delete is never one stray Enter away. An open card that becomes one
  // takes the keyboard off its buttons, but not out of a reason being typed.
  const rootRef = useRef<HTMLDivElement>(null);
  const keyboardStart = timedOut ? null : approvalKeyboardStart(request, card);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const typing = root?.contains(document.activeElement) && !(document.activeElement instanceof HTMLButtonElement);
    if (keyboardStart === "card" && !typing) root?.focus({ preventScroll: true });
  }, [keyboardStart, itemId]);
  // The asking agent's own color, as on its questions; a scout keeps DAEX's.
  const colors = scoutName || !family ? undefined : agentCardColors(family);
  const signInTo = card.body.kind === "link" ? mcpCatalogueEntry(serverName) : null;
  const close = timedOut?.onDismiss ?? decline;
  const onKeyDown = cardEscapeHandler({ responding: !timedOut && busyId != null, onDecline: close });
  const limit = readPendingInputTimeLimit(request);
  const time = useCardTimeLimit(timedOut ? null : limit, sessionId);

  let body: ReactNode = null;
  if (timedOut) {
    body = (
      <>
        {card.body.kind === "approve" ? <ApproveSubject request={request} card={card} /> : null}
        <p className="ade-pc-foot" role="status">{stoppedWaitingText(request, limit?.waitsMs ?? 60_000)}</p>
        <CardActionRow
          actions={[
            { id: "retry", label: AGENT_CARD_LABELS.askToRetry, tone: "secondary", onClick: timedOut.onRetry, testId: "agent-card-ask-to-retry" },
            { id: "dismiss", label: AGENT_CARD_LABELS.dismiss, tone: "quiet", onClick: timedOut.onDismiss, testId: "agent-card-dismiss" },
          ]}
          busyId={null}
        />
      </>
    );
  } else if (card.body.kind === "link") {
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
    // A guest can answer this request, but only its owner can save a grant.
    const allowForChat = isGuest ? null : approve.allowForChat;
    const choices = (approve.choices ?? []).filter((choice) => !isGuest || choice.decision !== "accept_for_session");
    const needsOwner = isGuest && approve.allow === false
      && approve.choices?.some((choice) => choice.decision === "accept_for_session")
      && !choices.some((choice) => choice.decision === "accept");
    const typedNote = note.trim();
    const deny = () => answer("decline", "decline", undefined, approve.denyNote && typedNote ? typedNote : null);
    // The provider's own extra choices (ACP's "Reject always", Copilot's
    // whole-site allow, Droid's and Muse's own), each sent by its value.
    const choiceActions: CardAction[] = choices.map((choice, index) => ({
      id: `choice:${index}`,
      label: choice.label,
      busyLabel: AGENT_CARD_LABELS.sending,
      tone: choice.decision === "decline" ? "quiet" as const : "secondary" as const,
      onClick: () => answer(
        `choice:${index}`,
        choice.decision,
        { [approve.choiceQuestionId ?? "decision"]: [choice.value] },
        choice.decision === "decline" && approve.denyNote && typedNote ? typedNote : null,
      ),
      testId: "agent-card-choice",
    }));
    // No option fits a plain Allow (`allow: false`): only the provider's own
    // choices can approve, so no Allow is drawn that would go out as a cancel.
    const actions: CardAction[] = [
      ...(approve.allow === false
        ? []
        : [{ id: "accept", label: AGENT_CARD_LABELS.allow, busyLabel: AGENT_CARD_LABELS.sending, tone: deletes ? "danger" as const : "primary" as const, onClick: () => answer("accept", "accept"), testId: "agent-card-allow", autoFocus: keyboardStart === "allow" }]),
      ...(allowForChat
        ? [{
            id: "accept_for_session",
            label: allowForChat.label,
            busyLabel: AGENT_CARD_LABELS.sending,
            tone: "secondary" as const,
            onClick: () => answer("accept_for_session", "accept_for_session"),
            testId: "agent-card-allow-for-chat",
          }]
        : []),
      ...choiceActions,
      { id: "decline", label: AGENT_CARD_LABELS.deny, busyLabel: AGENT_CARD_LABELS.sending, tone: "quiet", onClick: deny, testId: "agent-card-deny" },
    ];
    body = (
      <>
        <ApproveSubject request={request} card={card} />
        {approve.denyNote && noteOpen ? (
          <textarea
            className="ade-acf-note-input"
            data-testid="agent-card-deny-note"
            aria-label={AGENT_CARD_LABELS.denyNotePlaceholder}
            placeholder={AGENT_CARD_LABELS.denyNotePlaceholder}
            value={note}
            rows={2}
            autoFocus
            disabled={busyId != null}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              // Esc leaves the field only; the typed reason stays.
              if (event.key === "Escape") {
                event.stopPropagation();
                (event.target as HTMLTextAreaElement).blur();
              }
            }}
          />
        ) : null}
        <CardActionRow
          actions={actions}
          busyId={busyId}
          trail={(approve.denyNote && !noteOpen) || limit ? (
            <>
              {approve.denyNote && !noteOpen ? (
                <button
                  type="button"
                  className="ade-pc-btn"
                  data-kind="quiet"
                  data-testid="agent-card-deny-note-toggle"
                  disabled={busyId != null}
                  onClick={() => setNoteOpen(true)}
                >
                  {AGENT_CARD_LABELS.denyWithNote}
                </button>
              ) : null}
              {limit ? <CardTimeNote limit={limit} ending={time.ending} /> : null}
            </>
          ) : null}
        />
        {needsOwner ? <p className="ade-pc-foot">Only the owner can approve this request.</p> : null}
        {request.subagent && allowForChat && !allowForChat.savesRule ? (
          <p className="ade-pc-foot">
            {allowForChat.label} covers this whole chat: the main agent and all its subagents.
          </p>
        ) : null}
      </>
    );
  } else {
    // An ask with no fields left to answer (its questions did not parse):
    // the agent's words, and a way out, so the composer is never dead.
    const prose = approvalDescriptionText(request.description ?? request.questions[0]?.question);
    body = (
      <>
        {prose && prose !== card.headline ? (
          <ApprovalText as="div" text={prose} className="ade-acf-detail" />
        ) : null}
        <CardActionRow
          actions={[{ id: "decline", label: AGENT_CARD_LABELS.notNow, busyLabel: AGENT_CARD_LABELS.sending, tone: "primary", onClick: decline, testId: "agent-card-not-now", autoFocus: true }]}
          busyId={busyId}
        />
      </>
    );
  }

  return (
    <PromptCard
      testId={`agent-card-${card.body.kind}`}
      rootRef={rootRef}
      label={card.headline}
      asker={asker}
      question={card.headline}
      art={about
        ? <ApprovalArt about={about} serverName={serverName} family={family || null} />
        : signInTo ? <PlugArt app={<McpTile entry={signInTo} size={56} />} /> : undefined}
      sky={about ? APPROVAL_SKY[about.kind] : "60% 35%"}
      rootProps={{ ...(timedOut ? { "data-timed-out": "" } : {}), "data-approval": about?.kind, ...(colors ? { "data-agent": "", style: colors } : {}) }}
      chips={(
        <>
          {via.map((name, index) => <PromptCardChip key={`${index}:${name}`} title={name}>{name}</PromptCardChip>)}
          {deletes && !timedOut ? <PromptCardChip tone="danger"><Trash size={11} weight="bold" aria-hidden />Delete</PromptCardChip> : null}
          {timedOut ? <PromptCardChip testId="agent-card-timed-out">{AGENT_CARD_LABELS.timedOut}</PromptCardChip> : null}
        </>
      )}
      onClose={close}
      closeLabel={timedOut ? "Dismiss (Esc)" : "Not now (Esc)"}
      closeTestId={`agent-card-${card.body.kind}-close`}
      closeDisabled={!timedOut && (busyId != null || responding)}
      onKeyDown={onKeyDown}
    >
      {limit && !timedOut ? <CardTimeLine limit={limit} goneMs={time.goneMs} ending={time.ending} /> : null}
      {card.detail && card.body.kind !== "approve" ? (
        <div className="ade-acf-detail" data-testid="agent-card-detail">
          <ApprovalText as="div" text={redactCommandLine(card.detail)} />
        </div>
      ) : null}
      {body}
      {error ? <CardError id="agent-card-error" message={error} /> : null}
    </PromptCard>
  );
}

const SUBJECT_LABELS = { command: "Command", path: "Path", details: "Details" } as const;

/**
 * What an approval is about, as it will run: the provider's words, then the
 * exact command or path, masked, with every character a screen would not
 * draw named (`ApprovalText`). Long text scrolls in place; nothing is cut
 * silently. The prose is skipped when it only repeats the headline, and the
 * subject when the prose already spells it out.
 *
 * A command its provider explained (`summary`) reads in that order: what it
 * does, under whose words those are, then always the full command.
 */
function ApproveSubject({ request, card }: { request: PendingInputRequest; card: AgentCardV1 }) {
  const subject = card.body.kind === "approve" ? card.body.subject : null;
  const summary = card.body.kind === "approve" ? card.body.summary : null;
  const words = request.description ?? request.questions[0]?.question ?? null;
  // The asker's own title, or an MCP server's words, stand over the request's.
  const rawProse = card.detail && words && !card.detail.includes(words)
    ? words.includes(card.detail) ? words : `${card.detail}\n${words}`
    : card.detail ?? words;
  const prose = approvalDescriptionText(rawProse);
  const showProse = Boolean(prose && prose.trim() !== card.headline.trim());
  // The request's own arguments first: they keep every character as sent
  // (the descriptor's copy is trimmed); the descriptor covers a provider
  // that put the subject elsewhere.
  const detail = approvalRequestDetail(request)
    ?? (subject?.verbatim ? { text: redactCommandLine(subject.verbatim), kind: "command" as const } : null);
  // Skipped only when the prose on this card spells it out in full; the
  // headline is one cut-off line, so it never counts.
  if (summary && detail) {
    return (
      <>
        <div className="ade-acf-summary" data-testid="agent-card-summary">
          <span className="ade-acf-caption">{summary.label}</span>
          <ApprovalText as="div" text={redactCommandLine(summary.text)} className="ade-acf-summary-text" />
        </div>
        {summary.note ? (
          <ApprovalText as="div" text={redactCommandLine(summary.note)} className="ade-acf-detail" />
        ) : null}
        <SubjectBox detail={detail} caption="Full command" />
      </>
    );
  }
  const showDetail = detail != null && !(showProse && approvalDetailIsRedundant(detail, rawProse));
  return (
    <>
      {showProse && prose ? (
        <ApprovalText as="div" text={prose} className="ade-acf-detail" />
      ) : null}
      {showDetail && detail ? <SubjectBox detail={detail} /> : null}
    </>
  );
}

function SubjectBox({ detail, caption }: { detail: ApprovalRequestDetail; caption?: string }) {
  return (
    <div data-testid="agent-card-subject">
      {caption ? <span className="ade-acf-caption">{caption}</span> : null}
      <ApprovalText
        text={detail.text}
        label={SUBJECT_LABELS[detail.kind]}
        className="ade-acf-subject"
      />
    </div>
  );
}
