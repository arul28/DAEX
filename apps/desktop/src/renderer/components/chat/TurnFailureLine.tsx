import { useState } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { WarningCircle } from "@phosphor-icons/react";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { noticeTone } from "../ui/notice";
import {
  CHAT_QUIET_LINK_CLASS as LINK_CLASS,
  ChatDetailsText,
  formatChatErrorDetails,
  useChatTurnRetry,
} from "./chatCardPrimitives";

export type TurnFailureAction = { label: string; onClick: () => void } | { label: string; to: string };

/**
 * A failed turn in the transcript: one line, no box. The tone glyph and title
 * make it hard to miss; Retry and Details are quiet links. What the provider
 * actually said, and anything technical, waits behind Details.
 *
 * Usage limits never reach this line: their turn-end line says "Usage limit"
 * and the pill above the composer owns what happens next.
 */
export function TurnFailureLine({
  presentation,
  title,
  repeatCount = 1,
  disabled,
  onRetry,
  actions = [],
}: {
  presentation: ChatErrorPresentation;
  /** Overrides the presentation's title (a model at capacity). */
  title?: string;
  /** Identical failed retries folded into this line, itself included. */
  repeatCount?: number;
  disabled: boolean;
  /** Resolves to an error message when the retry could not start. */
  onRetry?: () => Promise<string | null>;
  /**
   * The steps that fix this failure (unlocking ADE Free Models), as quiet
   * links before Retry, the best one first. `to` opens a page of the app
   * instead (the spend cap's settings).
   */
  actions?: TurnFailureAction[];
}) {
  const { retryPending, retryError, retry } = useChatTurnRetry(onRetry);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const details = formatChatErrorDetails(presentation);
  const tone = noticeTone("warning");

  return (
    <div className="flex flex-col gap-1 px-1 font-sans text-[length:calc(var(--chat-font-size)*11/14)]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <WarningCircle size={14} weight="fill" aria-hidden className="shrink-0" style={{ color: tone.color }} />
        <span className="font-medium" style={{ color: tone.text }}>{title ?? presentation.title}</span>
        {repeatCount > 1 ? (
          <span className="tabular-nums text-fg/40" title={`Failed the same way ${repeatCount} times`}>×{repeatCount}</span>
        ) : null}
        {actions.map((action) => "to" in action ? (
          <AppLink key={action.label} to={action.to} label={action.label} />
        ) : (
          <button key={action.label} type="button" className={LINK_CLASS} onClick={action.onClick}>
            {action.label}
          </button>
        ))}
        {onRetry ? (
          <button type="button" className={LINK_CLASS} disabled={disabled || retryPending} onClick={() => { void retry(); }}>
            {retryPending ? "Retrying…" : "Retry"}
          </button>
        ) : null}
        {details ? (
          <button type="button" className={LINK_CLASS} aria-expanded={detailsOpen} onClick={() => setDetailsOpen((open) => !open)}>
            Details
          </button>
        ) : null}
      </div>
      {retryError ? (
        <span role="alert" className="pl-5 text-[length:calc(var(--chat-font-size)*10.5/14)]" style={{ color: noticeTone("error").text }}>
          {retryError}
        </span>
      ) : null}
      {detailsOpen && details ? <ChatDetailsText text={details} className="ml-5" /> : null}
    </div>
  );
}

/** A link to a page of the app; nothing outside the app's router (a test, a detached view). */
function AppLink({ to, label }: { to: string; label: string }) {
  if (!useInRouterContext()) return null;
  return <AppLinkButton to={to} label={label} />;
}

function AppLinkButton({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" className={LINK_CLASS} onClick={() => navigate(to)}>
      {label}
    </button>
  );
}
