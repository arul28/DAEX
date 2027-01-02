import { useState, type ReactNode } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { ArrowsClockwise, CaretDown, WarningCircle } from "@phosphor-icons/react";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { ChatDetailsText, formatChatErrorDetails, useChatTurnRetry } from "./chatCardPrimitives";
import "./turnFailureCard.css";

/**
 * `icon`: the service the step goes to (GitHub's mark). `testId`: the button's.
 * `run`: a step that takes a moment and can fail: the button waits for it, and
 * the message it resolves to shows on the card. One per card.
 */
export type TurnFailureAction =
  & { label: string; icon?: ReactNode; testId?: string; disabled?: boolean }
  & ({ onClick: () => void } | { to: string } | { run: () => Promise<string | null> });

/**
 * A failed turn in the transcript: one quiet box in the chat's own ink.
 *
 * - With no `body` it is one row: the warning glyph, the title, Retry and
 *   Details.
 * - With a `body` (a failure that has a way out) it is a card: whose failure
 *   it is as a real mark (`mark`: GitHub's, the model maker's), the title, one
 *   sentence, then the way out as the one filled button and any other beside
 *   it. `footer` is a strip under that (signing in to a provider of your own).
 *
 * Colour stays on the glyph, or on the mark's dot: the words are never amber.
 * What the provider actually said, and anything technical, waits behind
 * Details.
 *
 * Usage limits never reach this card: their turn-end line says "Usage limit"
 * and the pill above the composer owns what happens next.
 */
export function TurnFailureCard({
  presentation,
  title,
  body,
  mark,
  repeatCount = 1,
  disabled,
  onRetry,
  retryTestId,
  retryLabel = "Retry",
  actions = [],
  detailsIncludeTitle = false,
  footer,
  testId = "turn-failure",
}: {
  presentation: ChatErrorPresentation;
  /** Overrides the presentation's title (a model at capacity). */
  title?: string;
  /** The sentence under the title. Without one it stays behind Details. */
  body?: string;
  /** Whose failure it is, at 18px. Shown only beside a `body`. */
  mark?: ReactNode;
  /** Identical failed retries folded into this card, itself included. */
  repeatCount?: number;
  disabled: boolean;
  /** Resolves to an error message when the retry could not start. */
  onRetry?: () => Promise<string | null>;
  retryTestId?: string;
  retryLabel?: string;
  /**
   * The steps that fix this failure (unlocking DAEX Free Models), the best one
   * first: it is the filled button. `to` opens a page of the app instead (the
   * spend cap's settings).
   */
  actions?: TurnFailureAction[];
  /** The title shown is not the presentation's, so Details carries it too. */
  detailsIncludeTitle?: boolean;
  footer?: ReactNode;
  testId?: string;
}) {
  const { retryPending, retryError, retry } = useChatTurnRetry(onRetry);
  const runStep = actions.find((action): action is Extract<TurnFailureAction, { run: unknown }> => "run" in action);
  const step = useChatTurnRetry(runStep?.run);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // What the card already says isn't repeated under Details.
  const details = formatChatErrorDetails(
    body && body === [presentation.body, presentation.nextAction].filter(Boolean).join(" ")
      ? { ...presentation, body: "", nextAction: "" }
      : body && presentation.body === body ? { ...presentation, body: "" } : presentation,
    { includeTitle: detailsIncludeTitle },
  );
  const heading = title ?? presentation.title;

  const count = repeatCount > 1 ? (
    <span className="ade-tfc-count" title={`Failed the same way ${repeatCount} times`}>×{repeatCount}</span>
  ) : null;
  const steps = actions.map((action, index) => (
    <ActionButton
      key={action.label}
      action={action === runStep ? { ...action, disabled: action.disabled || step.retryPending, onClick: () => { void step.retry(); } } : action}
      primary={index === 0}
    />
  ));
  const quiet = (
    <span className="ade-tfc-quiet">
      {onRetry ? (
        <button
          type="button"
          className="kit-btn kit-btn-ghost"
          data-size="sm"
          data-testid={retryTestId}
          disabled={disabled || retryPending}
          onClick={() => { void retry(); }}
        >
          <ArrowsClockwise size={12} weight="bold" aria-hidden />
          {retryPending ? "Retrying…" : retryLabel}
        </button>
      ) : null}
      {details ? (
        <button
          type="button"
          className="kit-btn kit-btn-ghost"
          data-size="sm"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          Details
          <CaretDown size={10} weight="bold" aria-hidden className="ade-tfc-caret" />
        </button>
      ) : null}
    </span>
  );
  const under = (
    <>
      {step.retryError ?? retryError ? <p role="alert" className="ade-tfc-error">{step.retryError ?? retryError}</p> : null}
      {detailsOpen && details ? <ChatDetailsText text={details} className="ade-tfc-details" /> : null}
    </>
  );

  if (!body) {
    return (
      <div className="ade-tfc" data-shape="row" role="group" aria-label={heading} data-testid={testId}>
        <div className="ade-tfc-row">
          <WarningCircle size={15} weight="fill" aria-hidden className="ade-tfc-glyph" />
          <span className="ade-tfc-title">{heading}</span>
          {count}
          <span className="ade-tfc-row-actions">
            {steps}
            {quiet}
          </span>
        </div>
        {under}
      </div>
    );
  }

  return (
    <div className="ade-tfc" data-shape="card" role="group" aria-label={heading} data-testid={testId}>
      <div className="ade-tfc-main">
        <span className="ade-tfc-mark" aria-hidden>
          {mark ?? <WarningCircle size={18} weight="fill" className="ade-tfc-glyph" />}
          {mark ? <i className="ade-tfc-dot" /> : null}
        </span>
        <div className="ade-tfc-text">
          <p className="ade-tfc-title">{heading}{count}</p>
          <p className="ade-tfc-body">{body}</p>
          <div className="ade-tfc-actions">
            {steps}
            {quiet}
          </div>
          {under}
        </div>
      </div>
      {footer ? <div className="ade-tfc-foot">{footer}</div> : null}
    </div>
  );
}

function ActionButton({ action, primary }: { action: TurnFailureAction; primary: boolean }) {
  return "to" in action
    ? <RouteButton action={action} to={action.to} primary={primary} />
    : <StepButton action={action} primary={primary} onClick={"onClick" in action ? action.onClick : () => undefined} />;
}

/** A step that opens a page of the app; nothing outside the app's router (a detached view). */
function RouteButton(props: { action: TurnFailureAction; to: string; primary: boolean }) {
  return useInRouterContext() ? <RoutedButton {...props} /> : null;
}

function RoutedButton({ action, to, primary }: { action: TurnFailureAction; to: string; primary: boolean }) {
  const navigate = useNavigate();
  return <StepButton action={action} primary={primary} onClick={() => navigate(to)} />;
}

function StepButton({ action, primary, onClick }: { action: TurnFailureAction; primary: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={primary ? "kit-btn kit-btn-primary" : "kit-btn"}
      data-size="sm"
      data-testid={action.testId}
      disabled={action.disabled}
      onClick={onClick}
    >
      {action.icon}
      {action.label}
    </button>
  );
}
