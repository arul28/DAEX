/**
 * The parts the composer cards share: the connect card
 * (`IntegrationConnectCard.tsx`), the MCP server card (`McpServerCard.tsx`)
 * and the provider cards (`ProviderSignInCard.tsx`,
 * `ProviderLoginRecoveryCards.tsx`). Each takes the composer's place with a
 * branded banner ("Claude asks to …"), one row of fields and a button, an
 * error line under it, and a one-line receipt in the transcript. Styles:
 * `integrationConnectCard.css` (`ade-icc-*`).
 */
import React, { useCallback, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { flushSync } from "react-dom";
import { ArrowSquareOut, CheckCircle, Eye, EyeSlash, Plugs, Prohibit, Robot, SpinnerGap, X } from "@phosphor-icons/react";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { redactCommandLine } from "../../../shared/secretRedaction";
import { isImeComposing } from "../../lib/imeComposition";
import { ProviderLogo } from "../shared/ProviderLogos";
import { Banner } from "../ui/notice";
import { ApprovalText } from "./ApprovalText";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { useChatPaneScope } from "./agentChatApi";
import { ChatCard, ChatCardRow, ChatCardSub, ChatCardTitle } from "./chatCardPrimitives";
import "./integrationConnectCard.css";
import "./mcpServerCard.css";
import "./agentCardFrame.css";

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

/** "Claude asks to connect GitHub", with the asking agent's logo. */
export function CardHeading({
  askerFamily,
  asker,
  verb,
  title,
  mono = false,
  neutral = false,
}: {
  askerFamily: string;
  asker: string;
  verb: string;
  title: string;
  /** The title is a server name, not a brand. */
  mono?: boolean;
  /** "Your agent" with a plain mark: no provider logo, name or label. */
  neutral?: boolean;
}) {
  return (
    <span className="ade-icc-heading">
      <span className="ade-icc-asker" title={asker}>
        {neutral ? <Robot size={11} weight="duotone" aria-hidden /> : <ProviderLogo family={askerFamily} size={11} />}
      </span>
      <span className="ade-icc-heading-text">
        <span className="ade-icc-heading-dim">{asker} {verb} </span>
        <span className={mono ? "ade-icc-title ade-mcpc-title-mono" : "ade-icc-title"}>{title}</span>
      </span>
    </span>
  );
}

/**
 * The banner's last two buttons: the Settings page, and Not now. Not now
 * stops a running browser sign-in first, so a sign-in that finishes later
 * saves nothing for a card the person declined.
 */
export function CardBannerButtons({
  onOpenSettings,
  onDecline,
  responding = false,
  signingIn = false,
  cancelSignIn,
  testIdPrefix,
  settingsLabel = "Open settings",
}: {
  onOpenSettings: () => void;
  onDecline: () => void;
  responding?: boolean;
  /** A browser sign-in runs: Not now stops it first (`cancelSignIn`). */
  signingIn?: boolean;
  cancelSignIn?: () => void;
  testIdPrefix: string;
  settingsLabel?: string;
}) {
  return (
    <>
      <button
        type="button"
        className="ade-icc-setup-btn"
        title="Open in Settings"
        aria-label={settingsLabel}
        data-testid={`${testIdPrefix}-settings`}
        onClick={onOpenSettings}
      >
        <span>{settingsLabel}</span>
        <ArrowSquareOut size={11} weight="bold" aria-hidden />
      </button>
      <button
        type="button"
        className="ade-icc-close"
        disabled={responding}
        title="Close request"
        aria-label="Close request"
        data-testid={`${testIdPrefix}-decline`}
        onClick={() => {
          if (signingIn) cancelSignIn?.();
          onDecline();
        }}
      >
        <X size={13} weight="bold" />
      </button>
    </>
  );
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
}) {
  return (
    <ChatCard skin="line" data-testid={testId}>
      <ChatCardRow
        tone={state === "open" ? "running" : state === "done" ? "ok" : "idle"}
        {...(state === "open" ? { meta: AGENT_CARD_LABELS.receiptWaiting } : { icon: state === "done" ? CheckCircle : Prohibit })}
      >
        <ChatCardTitle>
          <span className="inline-flex items-center gap-1.5 align-middle">
            {logo}
            <span>
              {before ? <span className="font-normal text-fg/55">{before}</span> : null}
              {name}
              {after ? <span className="font-normal text-fg/55"> {after}</span> : null}
            </span>
          </span>
        </ChatCardTitle>
        {sub ? <ChatCardSub>{sub}</ChatCardSub> : null}
      </ChatCardRow>
    </ChatCard>
  );
}

/** One button on a card: what it does, and what it says while it does it. */
export type CardAction = {
  id: string;
  label: string;
  /** Shown with a spinner while this action is under way ("Sending…"). */
  busyLabel?: string;
  /** primary: the card's one main button; secondary: a bordered choice; quiet: a text link. */
  tone: "primary" | "secondary" | "quiet";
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
  lead,
}: {
  actions: readonly CardAction[];
  busyId: string | null;
  disabled?: boolean;
  /** Content before the buttons on the same line (a status, a hint). */
  lead?: ReactNode;
}) {
  const locked = disabled || busyId != null;
  return (
    <div className="ade-icc-row ade-acf-actions">
      {lead ?? <span className="ade-mcpc-spacer" />}
      {actions.map((action) => {
        const busy = busyId === action.id;
        const className = action.tone === "primary"
          ? "ade-icc-primary"
          : action.tone === "secondary" ? "ade-acf-secondary" : "ade-icc-link ade-icc-link-dim";
        return (
          <button
            key={action.id}
            type="button"
            className={className}
            disabled={locked}
            aria-busy={busy || undefined}
            title={action.title}
            data-testid={action.testId}
            autoFocus={action.autoFocus}
            onClick={action.onClick}
          >
            {busy ? <SpinnerGap size={12} weight="bold" className="motion-safe:animate-spin" /> : action.icon ?? null}
            {busy ? action.busyLabel ?? action.label : action.label}
          </button>
        );
      })}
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
 * The card's frame for an agent's ask (agentCard): who asks (the provider's
 * logo and name, then the MCP server or subagent), the headline, the close
 * button, then the body. A server in DAEX's MCP catalogue wears its brand.
 * A card in the transcript (turn health) has no close button and may bring
 * its own tile and accent.
 */
export function AgentCardFrame({
  askerFamily,
  askerName,
  via,
  headline,
  brand,
  tile,
  accent,
  onDecline,
  responding,
  onKeyDown,
  testId,
  className,
  children,
}: {
  askerFamily: string;
  askerName: string;
  /** The subagent and MCP server the ask came through. */
  via?: readonly string[];
  headline: string;
  brand?: { accent: string; inkDark: boolean; banner: CSSProperties; mark: (size: number) => ReactNode } | null;
  /** The banner's tile when the card has no brand (default: a plug). */
  tile?: ReactNode;
  /** The accent when the card has no brand. */
  accent?: string;
  /** Absent: no close button (the card is not the composer's). */
  onDecline?: () => void;
  responding: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  testId: string;
  className?: string;
  children: ReactNode;
}) {
  const cardAccent = brand?.accent ?? accent ?? "#8b7cf6";
  return (
    <div
      role="group"
      aria-label={headline}
      data-testid={testId}
      data-ink={brand?.inkDark ? "dark" : undefined}
      className={className ? `ade-icc ade-mcpc ade-acf ${className}` : "ade-icc ade-mcpc ade-acf"}
      style={{
        ["--ig-accent" as string]: cardAccent,
        ["--color-accent" as string]: cardAccent,
      }}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      <div className="ade-icc-banner ade-mcpc-banner" style={brand?.banner}>
        <span className="ade-icc-logo">
          {brand ? (
            <span className="ade-acf-brand-tile" style={{ color: "#fff" }} aria-hidden>{brand.mark(17)}</span>
          ) : (
            <span className="ade-mcpc-tile" aria-hidden>{tile ?? <Plugs size={17} weight="duotone" />}</span>
          )}
        </span>
        <span className="ade-icc-heading ade-acf-heading">
          <span className="ade-acf-asker">
            <span className="ade-icc-asker" title={askerName}><ProviderLogo family={askerFamily} size={11} /></span>
            <span className="ade-icc-heading-dim">{askerName}</span>
            {via?.map((name, index) => <span key={`${index}:${name}`} className="ade-acf-via">{name}</span>)}
          </span>
          <span className="ade-icc-title ade-acf-headline">{headline}</span>
        </span>
        {onDecline ? (
          <span className="ade-icc-banner-tools">
            <button
              type="button"
              className="ade-icc-close"
              disabled={responding}
              title="Not now (Esc)"
              aria-label="Not now"
              data-testid={`${testId}-close`}
              onClick={onDecline}
            >
              <X size={13} weight="bold" />
            </button>
          </span>
        ) : null}
      </div>
      <div className="ade-icc-body">{children}</div>
    </div>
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
        <p className="ade-icc-reason">{labels.notOpenable}</p>
        <div data-testid="agent-card-link-url">
          {/* Shown masked and with hidden characters named; Copy link copies it exactly. */}
          <ApprovalText as="div" text={redactCommandLine(url)} className="ade-acf-url" />
        </div>
        <CardActionRow actions={[copyAction, notNow, continueAction("secondary", false)]} busyId={busyId} lead={<CardStatus text={status} />} />
      </>
    );
  }
  const actions: CardAction[] = opened
    ? [
        copyAction,
        { id: "open", label: labels.openAgain, tone: "quiet", onClick: onOpen, title: url, testId: "agent-card-link-open-again" },
        notNow,
        continueAction("primary", true),
      ]
    : [
        copyAction,
        notNow,
        { id: "open", label: labels.open, busyLabel: labels.opening, tone: "primary", onClick: onOpen, title: url, testId: "agent-card-link-open", autoFocus: true, icon: <ArrowSquareOut size={12} weight="bold" /> },
      ];
  return (
    <>
      {opened && retriesOnAccept ? <p className="ade-icc-reason ade-acf-note">{labels.retriesOnAccept}</p> : null}
      <CardActionRow
        actions={actions}
        busyId={busyId}
        lead={<span className="ade-acf-host" title={url}>{host}<CardStatus text={status} /></span>}
      />
    </>
  );
}
