/**
 * The parts the cards in the prompt box share (`PromptCard.tsx`) and the
 * provider cards (`ProviderSignInCard.tsx`, `ProviderLoginRecoveryCards.tsx`)
 * use too: a field, who asks, the row of buttons, a link's buttons, the error
 * line and the one-line receipt in the transcript. Styles: `promptCard.css`,
 * and `integrationConnectCard.css` (`ade-icc-*`) for what both kinds use.
 */
import { useCallback, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { flushSync } from "react-dom";
import { ArrowSquareOut, CheckCircle, Eye, EyeSlash, Prohibit, SpinnerGap } from "@phosphor-icons/react";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { redactCommandLine } from "../../../shared/secretRedaction";
import { isImeComposing } from "../../lib/imeComposition";
import { Banner } from "../ui/notice";
import { ApprovalText } from "./ApprovalText";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { useChatPaneScope } from "./agentChatApi";
import { cn } from "../ui/cn";
import { CHAT_CARD_BODY_TEXT, CHAT_QUIET_LINK_CLASS, ChatCard, ChatCardRow, ChatCardSub, ChatCardTitle, ChatDetailsText } from "./chatCardPrimitives";
import "./integrationConnectCard.css";

/** One field on the card's row: a key (hidden, with Show), or plain text. */
export function CardFieldInput({
  kind,
  label,
  showLabel = false,
  placeholder,
  title,
  value,
  onChange,
  onSubmit,
  disabled,
  autoFocus,
  testId,
  inputRef,
  autoComplete,
  tools,
}: {
  kind: "secret" | "text" | "url" | "email";
  label: string;
  /** Show a crisp visible label above the input (used on multi-field cards). */
  showLabel?: boolean;
  placeholder: string;
  title?: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  disabled: boolean;
  autoFocus: boolean;
  testId: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Overrides the default (`new-password` for a key): a sign-in asks `current-password`. */
  autoComplete?: string;
  /** More buttons inside the field (a key button); `mask` hides a shown key now. */
  tools?: (mask: () => void) => ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  const mask = useCallback(() => flushSync(() => setRevealed(false)), []);
  const secret = kind === "secret";
  const control = (
    <span className="ade-icc-input" data-secret={secret ? "true" : undefined} title={title}>
      <input
        type={secret && !revealed ? "password" : kind === "email" ? "email" : "text"}
        aria-label={label}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        ref={inputRef}
        autoComplete={autoComplete ?? (secret ? "new-password" : kind === "email" ? "email" : "off")}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        placeholder={placeholder}
        data-testid={testId}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
          event.preventDefault();
          onSubmit();
        }}
      />
      {tools?.(mask)}
      {secret ? (
        <button
          type="button"
          className="ade-icc-icon-button"
          disabled={disabled}
          aria-label={revealed ? "Hide" : "Show"}
          title={revealed ? "Hide" : "Show"}
          onClick={() => setRevealed((prev) => !prev)}
        >
          {revealed ? <EyeSlash size={13} /> : <Eye size={13} />}
        </button>
      ) : null}
    </span>
  );
  if (!showLabel) return control;
  return (
    <span className="ade-icc-labeled-field" data-secret={secret ? "true" : undefined}>
      <span className="ade-icc-field-label">{label}</span>
      {control}
    </span>
  );
}

/**
 * Who a card says asks: in a scout's chat the scout by its name, else the
 * agent. `family` is the agent's provider, for its logo.
 */
export function useCardAsker(
  source: string | null | undefined,
  chatProvider: string | null | undefined,
): { family: string; name: string; scoutName: string | null } {
  const scoutName = useChatPaneScope()?.scoutName || null;
  const family = cardAskerFamily(source, chatProvider);
  return { family, name: scoutName ?? providerDisplayName(family), scoutName };
}

/** Esc stops a running sign-in first; otherwise it says not now. */
export function cardEscapeHandler(args: {
  signingIn?: boolean;
  cancelSignIn?: () => void;
  responding: boolean;
  onDecline: () => void;
}) {
  return (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (args.signingIn && args.cancelSignIn) args.cancelSignIn();
    else if (!args.responding) args.onDecline();
  };
}

/** Why the last answer did not go through: a refused key, a failed sign-in. The person fixes it. */
export function CardError({ id, message }: { id: string; message: string }) {
  return (
    <div data-testid={id}>
      <Banner layout="inline" model={{ id, tone: "error", title: message, report: false }} />
    </div>
  );
}

/** The card's line in the transcript: waiting, done, or not done. */
export function CardReceipt({
  testId,
  logo,
  state,
  name,
  before,
  after,
  sub,
  details,
}: {
  testId: string;
  logo: ReactNode;
  state: "open" | "done" | "not-done";
  name: string;
  /** Dim words before the name ("Connect "). */
  before?: string;
  /** Dim words after it ("connected with a token"). */
  after?: string;
  sub?: ReactNode;
  /** The exact words behind it (a provider's error), under a "Details" link. */
  details?: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  return (
    <ChatCard skin="line" data-testid={testId}>
      <ChatCardRow
        align={sub ? "top" : "center"}
        tone={state === "open" ? "running" : state === "done" ? "ok" : "idle"}
        {...(state === "open" ? { meta: AGENT_CARD_LABELS.receiptWaiting } : { icon: state === "done" ? CheckCircle : Prohibit })}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {logo}
          <ChatCardTitle>
            {before ? <span className="font-normal text-fg/55">{before}</span> : null}
            {name}
            {after ? <span className="font-normal text-fg/55"> {after}</span> : null}
          </ChatCardTitle>
          {details ? (
            <button
              type="button"
              className={cn(CHAT_QUIET_LINK_CLASS, CHAT_CARD_BODY_TEXT, "shrink-0")}
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              Details
            </button>
          ) : null}
        </div>
        {sub ? <ChatCardSub>{sub}</ChatCardSub> : null}
      </ChatCardRow>
      {details && detailsOpen ? <ChatDetailsText text={details} className="ml-[26px] mt-1.5" /> : null}
    </ChatCard>
  );
}

/** One button on a card: what it does, and what it says while it does it. */
export type CardAction = {
  id: string;
  label: string;
  /** Shown with a spinner while this action is under way ("Sending…"). */
  busyLabel?: string;
  /** primary: the card's one main button; danger: the same, for one that deletes; secondary: a bordered choice; quiet: a text link. */
  tone: "primary" | "danger" | "secondary" | "quiet";
  onClick: () => void;
  title?: string;
  icon?: ReactNode;
  testId?: string;
  autoFocus?: boolean;
};

/**
 * The card's buttons. While one runs (`busyId`), it shows its spinner and
 * in-progress words and every button is disabled, so a click changes the card
 * at once and cannot be sent twice.
 */
export function CardActionRow({
  actions,
  busyId,
  disabled = false,
  trail,
}: {
  actions: readonly CardAction[];
  busyId: string | null;
  disabled?: boolean;
  /** What sits at the row's far end (a status, a quiet button). */
  trail?: ReactNode;
}) {
  const locked = disabled || busyId != null;
  return (
    <div className="ade-pc-actions">
      {actions.map((action) => {
        const busy = busyId === action.id;
        return (
          <button
            key={action.id}
            type="button"
            className="ade-pc-btn"
            data-kind={action.tone === "secondary" ? undefined : action.tone}
            disabled={locked}
            aria-busy={busy || undefined}
            title={action.title}
            data-testid={action.testId}
            autoFocus={action.autoFocus}
            onClick={action.onClick}
          >
            {busy ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : action.icon ?? null}
            {busy ? action.busyLabel ?? action.label : action.label}
          </button>
        );
      })}
      {trail ? <span className="ade-pc-push ade-pc-trail">{trail}</span> : null}
    </div>
  );
}

/** A short line that says what just happened on the card; screen readers hear it. */
export function CardStatus({ text, testId }: { text: string | null; testId?: string }) {
  return (
    <span className="ade-acf-status" role="status" aria-live="polite" data-testid={testId}>
      {text}
    </span>
  );
}

/**
 * A link the agent needs the person to open (an MCP sign-in). First "Open
 * <host>"; once opened, the main button becomes "I've signed in — continue"
 * and Open again stays one click away. A link that cannot be opened from here
 * (not http or https) shows why, with the link as plain text to copy.
 */
export function CardLinkAction({
  url,
  host,
  openable,
  opened,
  retriesOnAccept,
  busyId,
  onOpen,
  onContinue,
  onDecline,
  labels,
}: {
  url: string;
  host: string;
  openable: boolean;
  opened: boolean;
  retriesOnAccept: boolean;
  busyId: string | null;
  onOpen: () => void;
  onContinue: () => void;
  onDecline: () => void;
  labels: {
    open: string;
    opening: string;
    continue: string;
    sending: string;
    openAgain: string;
    copy: string;
    notNow: string;
    notOpenable: string;
    retriesOnAccept: string;
  };
}) {
  const [status, setStatus] = useState<string | null>(null);
  const copy = useCallback(() => {
    void copyTextToClipboard(url).then((ok) => setStatus(ok ? "Link copied" : "Couldn't copy the link. Select it and copy it yourself."));
  }, [url]);
  const copyAction: CardAction = { id: "copy", label: labels.copy, tone: "quiet", onClick: copy, title: url, testId: "agent-card-link-copy" };
  const notNow: CardAction = { id: "decline", label: labels.notNow, tone: "quiet", onClick: onDecline, testId: "agent-card-link-decline" };
  const continueAction = (tone: CardAction["tone"], autoFocus: boolean): CardAction => ({
    id: "accept", label: labels.continue, busyLabel: labels.sending, tone, onClick: onContinue, testId: "agent-card-link-continue", autoFocus, icon: <CheckCircle size={12} weight="bold" />,
  });
  if (!openable) {
    // Opened by hand somewhere else: the person still tells the agent when
    // they are done.
    return (
      <>
        <p className="ade-pc-fact">{labels.notOpenable}</p>
        <div data-testid="agent-card-link-url">
          {/* Shown masked and with hidden characters named; Copy link copies it exactly. */}
          <ApprovalText as="div" text={redactCommandLine(url)} className="ade-acf-url" />
        </div>
        <CardActionRow actions={[continueAction("secondary", false), notNow, copyAction]} busyId={busyId} trail={<CardStatus text={status} />} />
      </>
    );
  }
  const actions: CardAction[] = opened
    ? [
        continueAction("primary", true),
        { id: "open", label: labels.openAgain, tone: "secondary", onClick: onOpen, title: url, testId: "agent-card-link-open-again" },
        notNow,
      ]
    : [
        { id: "open", label: labels.open, busyLabel: labels.opening, tone: "primary", onClick: onOpen, title: url, testId: "agent-card-link-open", autoFocus: true, icon: <ArrowSquareOut size={13} weight="bold" /> },
        notNow,
      ];
  return (
    <>
      {opened ? <p className="ade-pc-fact" title={url}><b>{host}</b></p> : null}
      {opened && retriesOnAccept ? <p className="ade-pc-fact">{labels.retriesOnAccept}</p> : null}
      <CardActionRow
        actions={actions}
        busyId={busyId}
        trail={(
          <>
            <CardStatus text={status} />
            <button type="button" className="ade-pc-btn" data-kind="quiet" disabled={busyId != null} title={url} data-testid="agent-card-link-copy" onClick={copy}>{labels.copy}</button>
          </>
        )}
      />
    </>
  );
}
