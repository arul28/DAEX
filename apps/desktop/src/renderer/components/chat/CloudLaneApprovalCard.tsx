/**
 * The card for starting (or waking) a computer on DAEX Cloud
 * (`CLOUD_LANE_APPROVAL_METADATA_KEY`): a Linux lane, a Mac lane or the
 * DAEX Cloud iPhone, with what it costs on the tag.
 *
 * The three always-allow choices open inside the card, from the arrow on the
 * main button, so they cover nothing.
 *
 * Always user-only (`ADE_CLOUD_APPROVAL_METADATA_KEY` in `isUserOnlyConsentCard`):
 * no agent or parent chat can answer it or save an always-allow rule.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  CaretDown,
  ChatCircle,
  Cloud,
  Desktop,
  DeviceMobile,
  GitBranch,
  Globe,
  Robot,
  SpinnerGap,
  WarningCircle,
} from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  CLOUD_LANE_APPROVAL_QUESTION_ID,
  isCloudLaneApprovalAlwaysValue,
  type CloudLaneApprovalAlwaysOptionValue,
  type CloudLaneApprovalCardMetadata,
  type CloudLaneApprovalOptionValue,
} from "../../../shared/cloudLaneApprovalCard";
import { BRAND } from "../../../shared/brand";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { isImeComposing } from "../../lib/imeComposition";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useChatPaneScope } from "./agentChatApi";
import { CardError, CardReceipt, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardFact, PromptCardReceiptMark, usePromptCardAsker } from "./PromptCard";
import { CloudComputerArt, type PriceTag } from "./promptCardArt";

type CloudOs = CloudLaneApprovalCardMetadata["os"];

const SKY: Record<CloudOs, string> = { linux: "30% 40%", mac: "58% 30%", iphone: "88% 55%" };

/** What the card's words say it costs. Null when they name no price: then no tag is drawn. */
export function cloudPriceTag(words: string): PriceTag | null {
  if (/never use your/i.test(words)) return { amount: "Free" };
  const match = /(\d+(?:\.\d+)?) \w+ (?:an? |for each |per )(minute|hour)/.exec(words);
  if (!match) return null;
  if (Number(match[1]) === 0) return { amount: "Free" };
  return { amount: match[1]!, unit: match[2] === "hour" ? "an hour" : "a minute" };
}

/** An option's own words, without the "Always allow" the card already says. */
function scopeOf(label: string): string {
  const scope = label.replace(/^Always allow\s+/i, "");
  return scope.charAt(0).toUpperCase() + scope.slice(1);
}

function AlwaysOptionIcon({ value, isScout }: { value: CloudLaneApprovalAlwaysOptionValue; isScout: boolean }) {
  if (value === "always_agent") return isScout ? <Robot size={17} /> : <ChatCircle size={17} />;
  if (value === "always_project") return <GitBranch size={17} />;
  return <Globe size={17} />;
}

function alwaysHeadingFor(os: CloudOs): string {
  if (os === "mac") return `Always allow ${BRAND.CLOUD_NAME} Macs for…`;
  if (os === "iphone") return `Always allow the ${BRAND.CLOUD_NAME} iPhone for…`;
  return "Always allow Linux lanes for…";
}

function subjectFor(os: CloudOs): string {
  if (os === "mac") return `${BRAND.CLOUD_NAME} Mac lane`;
  if (os === "iphone") return `${BRAND.CLOUD_NAME} iPhone`;
  return `${BRAND.CLOUD_NAME} lane`;
}

export function CloudLaneApprovalComposer({
  request,
  card,
  responding,
  error,
  onAnswer,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: CloudLaneApprovalCardMetadata;
  responding: boolean;
  error: string | null;
  onAnswer: (answers: Record<string, string>) => void;
  onDecline: () => void;
  chatProvider?: string | null;
}) {
  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  const isScoutChat = Boolean(useChatPaneScope()?.scoutName);
  const [choosing, setChoosing] = useState(false);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const optionsRef = useRef<HTMLDivElement | null>(null);
  const hasAlwaysOptions = card.alwaysAllowOptions.length > 0;
  const showsOptions = choosing && hasAlwaysOptions;

  useEffect(() => {
    if (showsOptions) optionsRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [showsOptions]);

  const back = () => {
    setChoosing(false);
    requestAnimationFrame(() => moreRef.current?.focus());
  };
  const choose = (value: CloudLaneApprovalOptionValue) => {
    if (!responding) onAnswer({ [CLOUD_LANE_APPROVAL_QUESTION_ID]: value });
  };

  const moveBetweenOptions = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(optionsRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
        : event.key === "ArrowDown" ? (at + 1) % items.length
          : event.key === "ArrowUp" ? (at <= 0 ? items.length : at) - 1
            : null;
    if (next == null) return;
    event.preventDefault();
    event.stopPropagation();
    items[next]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (showsOptions) back();
      else if (!responding) onDecline();
      return;
    }
    if (showsOptions) {
      moveBetweenOptions(event);
      return;
    }
    if (event.key === "ArrowDown" && hasAlwaysOptions && !responding) {
      event.preventDefault();
      setChoosing(true);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !responding) {
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      event.preventDefault();
      choose("yes");
    }
  };

  const alwaysAllowedLink = (
    <button
      type="button"
      className="ade-pc-btn ade-pc-push"
      data-kind="quiet"
      title={`Settings › ${BRAND.CLOUD_NAME}`}
      data-testid="cloud-lane-approval-settings-link"
      onClick={() => navigateToAppTarget({ kind: "settings", entryId: "integrations.ade-cloud-agent-limits" })}
    >
      Always allowed
    </button>
  );

  return (
    <PromptCard
      testId="cloud-lane-approval-card"
      label={card.question}
      asker={asker}
      question={showsOptions ? alwaysHeadingFor(card.os) : card.question}
      art={<CloudComputerArt os={card.os} price={cloudPriceTag(card.specsLine)} />}
      sky={SKY[card.os]}
      onClose={onDecline}
      closeLabel="Not now"
      closeTestId="cloud-lane-approval-close"
      closeDisabled={responding}
      onKeyDown={handleKeyDown}
    >
      {/* What it starts and costs stays on show with the choices: "Just this once" starts it from there too. */}
      {card.specsLine ? <PromptCardFact>{card.specsLine}</PromptCardFact> : null}
      {card.detailLine ? <PromptCardFact>{card.detailLine}</PromptCardFact> : null}
      {card.limitNotice ? (
        <p className="ade-pc-note" data-tone="warn" role="status" data-testid="cloud-lane-approval-limit-notice">
          <WarningCircle size={15} weight="fill" aria-hidden />
          <span>{card.limitNotice}</span>
        </p>
      ) : null}
      {showsOptions ? (
        <>
          <div ref={optionsRef} className="ade-pc-options" role="group" aria-label={alwaysHeadingFor(card.os)} data-testid="cloud-lane-approval-always-menu">
            {card.alwaysAllowOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="ade-pc-option"
                disabled={responding}
                aria-label={option.hint ? `${option.label}. ${option.hint}` : option.label}
                data-testid={`cloud-lane-approval-${option.value}`}
                onClick={() => choose(option.value)}
              >
                <span className="ade-pc-option-icon" aria-hidden>
                  <AlwaysOptionIcon value={option.value} isScout={isScoutChat || option.hint === "On all machines"} />
                </span>
                <span className="ade-pc-option-text">
                  <b>{scopeOf(option.label)}</b>
                  {option.hint ? <span>{option.hint}</span> : null}
                </span>
              </button>
            ))}
          </div>
          {card.alwaysAllowNote ? <PromptCardFact>{card.alwaysAllowNote}</PromptCardFact> : null}
          <div className="ade-pc-actions">
            <button type="button" className="ade-pc-btn" disabled={responding} data-testid="cloud-lane-approval-once" onClick={() => choose("yes")}>
              {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
              Just this once
            </button>
            <button type="button" className="ade-pc-btn" data-kind="quiet" disabled={responding} data-testid="cloud-lane-approval-back" onClick={back}>Back</button>
            {alwaysAllowedLink}
          </div>
        </>
      ) : (
        <div className="ade-pc-actions">
          <span className="ade-pc-split">
            <button type="button" className="ade-pc-btn" data-kind="primary" disabled={responding} data-testid="cloud-lane-approval-confirm" onClick={() => choose("yes")}>
              {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
              {card.confirmLabel}
            </button>
            {hasAlwaysOptions ? (
              <button
                ref={moreRef}
                type="button"
                className="ade-pc-btn"
                data-kind="primary"
                disabled={responding}
                aria-expanded={false}
                aria-label="Always allow options"
                title="Always allow options"
                data-testid="cloud-lane-approval-more"
                onClick={() => setChoosing(true)}
              >
                <CaretDown size={13} weight="bold" aria-hidden />
              </button>
            ) : null}
          </span>
          <button type="button" className="ade-pc-btn" disabled={responding} data-testid="cloud-lane-approval-decline" onClick={onDecline}>Not now</button>
          {alwaysAllowedLink}
        </div>
      )}
      {error ? <CardError id="cloud-lane-approval-error" message={error} /> : null}
    </PromptCard>
  );
}

export function CloudLaneApprovalReceipt({
  card,
  resolution,
  answers,
}: {
  card: CloudLaneApprovalCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <PromptCardReceiptMark>
      {card.os === "mac" ? <Desktop size={12} weight="fill" /> : card.os === "iphone" ? <DeviceMobile size={12} weight="fill" /> : <Cloud size={12} weight="fill" />}
    </PromptCardReceiptMark>
  );
  const subject = subjectFor(card.os);
  const isWake = /^wake\b/i.test(card.confirmLabel);

  if (resolution === null) {
    return (
      <CardReceipt
        testId="cloud-lane-approval-receipt-open"
        logo={logo}
        state="open"
        before={isWake ? "Wake " : "Start "}
        name={subject}
      />
    );
  }
  const raw = ownQuestionValue(answers, CLOUD_LANE_APPROVAL_QUESTION_ID);
  const picked = Array.isArray(raw) ? raw[0] : raw;
  const accepted = resolution === "accepted";
  const verbPast = isWake ? "woke" : "started";
  let after: string;
  if (!accepted) {
    after = resolution === "declined" ? "not now" : "closed";
  } else if (isCloudLaneApprovalAlwaysValue(picked)) {
    const matched = card.alwaysAllowOptions.find((option) => option.value === picked);
    const scope = matched ? matched.label.replace(/^Always allow\s+/i, "") : "always allowed";
    after = `${verbPast} and always allowed (${scope})`;
  } else {
    after = `${verbPast} once`;
  }
  return (
    <CardReceipt
      testId="cloud-lane-approval-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name={subject}
      after={after}
    />
  );
}
