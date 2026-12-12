/**
 * Crisp, warm, non-technical question card for `daex apple plan <intent> --ask`
 * (`APPLE_PLAN_CARD_METADATA_KEY`).
 *
 * Always user-only (`isUserOnlyConsentCard`): no agent or parent chat can answer
 * it or write saved preferences / spend consents on the person's behalf.
 */

import { useMemo, useState } from "react";
import {
  Check,
  Cloud,
  Desktop,
  DeviceMobile,
  Info,
  SpinnerGap,
  X,
} from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SPEND_CAP_QUESTION_ID,
  type ApplePlanCardMetadata,
  type ApplePlanCardOption,
} from "../../../shared/applePlan";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { ProviderLogo } from "../shared/ProviderLogos";
import { CtoAvatar } from "../cto/avatar/CtoAvatar";
import { useCtoLook } from "../cto/ctoLook";
import { useChatPaneScope } from "./agentChatApi";
import { CardError, CardReceipt } from "./composerCardParts";
import "./applePlanCard.css";

function OptionGlyph({ option, size = 15 }: { option: ApplePlanCardOption; size?: number }) {
  if (option.id === "cloud-iphone" || option.id.startsWith("release-cloud")) {
    return <Cloud size={size} weight="duotone" />;
  }
  if (option.id.startsWith("physical-iphone:") || option.id.includes("iphone") || option.id.includes("testflight")) {
    return <DeviceMobile size={size} weight="duotone" />;
  }
  return <Desktop size={size} weight="duotone" />;
}

/** Splits `"Mac Studio · Free"` -> `"Mac Studio"` so the badge never repeats the suffix. */
function cleanOptionTitle(label: string): string {
  const parts = label.split(/\s+·\s+/);
  return parts[0]?.trim() || label;
}

export function ApplePlanComposer({
  request,
  card,
  responding,
  error,
  onAnswer,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: ApplePlanCardMetadata;
  responding: boolean;
  error: string | null;
  onAnswer: (answers: Record<string, string>) => void;
  onDecline: () => void;
  chatProvider?: string | null;
}) {
  const scoutLook = useCtoLook();
  const scoutName = useChatPaneScope()?.scoutName;
  const askerFamily = cardAskerFamily(request.source, chatProvider);
  const asker = scoutName || providerDisplayName(askerFamily);

  const defaultSelectedId = useMemo(
    () => card.options.find((opt) => opt.recommended)?.id ?? card.options[0]?.id ?? "",
    [card.options],
  );
  const [selectedId, setSelectedId] = useState<string>(defaultSelectedId);
  const [remember, setRemember] = useState<boolean>(card.canRemember);
  const [spendCapMinutes, setSpendCapMinutes] = useState<number>(card.defaultSpendCapMinutes);

  const selectedOption = card.options.find((opt) => opt.id === selectedId) ?? card.options[0] ?? null;
  const rememberScopeValue = /project/i.test(card.rememberScopeLabel) ? "project" : "lane";

  const submit = () => {
    if (responding || !selectedOption) return;
    const answers: Record<string, string> = {
      [APPLE_PLAN_OPTION_QUESTION_ID]: selectedOption.id,
      ...(card.canRemember ? { [APPLE_PLAN_REMEMBER_QUESTION_ID]: remember ? rememberScopeValue : "once" } : {}),
      ...(remember && selectedOption.requiresSpendConsent
        ? { [APPLE_PLAN_SPEND_CAP_QUESTION_ID]: String(spendCapMinutes) }
        : {}),
    };
    onAnswer(answers);
  };

  return (
    <div
      className="ade-ap-card"
      data-testid="apple-plan-card"
      role="region"
      aria-label={card.question}
    >
      <div className="ade-ap-head">
        <span className="ade-ap-asker">
          {scoutName ? (
            <CtoAvatar look={scoutLook} state="idle" size={15} />
          ) : (
            <ProviderLogo family={askerFamily} size={14} />
          )}
          <span className="ade-ap-asker-name">{asker}</span>
        </span>
        <button
          type="button"
          className="ade-ap-close-btn"
          aria-label="Close"
          title="Not now"
          disabled={responding}
          onClick={onDecline}
          data-testid="apple-plan-close"
        >
          <X size={13} weight="bold" />
        </button>
      </div>

      <div className="ade-ap-body">
        <div className="ade-ap-title-row">
          <span className="ade-ap-mark" aria-hidden>
            <DeviceMobile size={15} weight="duotone" />
          </span>
          <div className="ade-ap-title-copy">
            <div className="ade-ap-question">{card.question}</div>
            {card.notice ? (
              <div className="ade-ap-notice" role="status" data-testid="apple-plan-notice">
                <Info size={13} weight="regular" className="ade-ap-notice-icon" />
                <span>{card.notice}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="ade-ap-options" role="radiogroup" aria-label={card.question}>
          {card.options.map((opt) => {
            const active = opt.id === selectedOption?.id;
            const title = cleanOptionTitle(opt.label);
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={responding}
                className={`ade-ap-option${active ? " is-selected" : ""}`}
                onClick={() => setSelectedId(opt.id)}
                data-testid={`apple-plan-option-${opt.id}`}
              >
                <span className="ade-ap-option-icon" data-cost={opt.costKind} aria-hidden>
                  <OptionGlyph option={opt} size={15} />
                </span>
                <span className="ade-ap-option-text">
                  <span className="ade-ap-option-top">
                    <span className="ade-ap-option-title">{title}</span>
                    <span className="ade-ap-badge" data-cost={opt.costKind}>
                      {opt.costBadge}
                    </span>
                    {opt.recommended ? (
                      <span className="ade-ap-rec">Recommended</span>
                    ) : null}
                  </span>
                  {opt.subtitle ? (
                    <span className="ade-ap-option-sub">{opt.subtitle}</span>
                  ) : null}
                </span>
                <span className="ade-ap-radio-dot" aria-hidden>
                  {active ? <Check size={11} weight="bold" /> : null}
                </span>
              </button>
            );
          })}
        </div>

        <div className="ade-ap-footer">
          <div className="ade-ap-footer-left">
            {card.canRemember ? (
              <label className="ade-ap-remember">
                <input
                  type="checkbox"
                  checked={remember}
                  disabled={responding}
                  onChange={(e) => setRemember(e.target.checked)}
                  data-testid="apple-plan-remember"
                />
                <span>{card.rememberScopeLabel}</span>
              </label>
            ) : null}
            {remember && selectedOption?.requiresSpendConsent ? (
              <label className="ade-ap-cap-picker">
                <span>Daily cap</span>
                <select
                  value={spendCapMinutes}
                  disabled={responding}
                  onChange={(e) => setSpendCapMinutes(Number(e.target.value) || card.defaultSpendCapMinutes)}
                  data-testid="apple-plan-spend-cap"
                >
                  {[15, 30, 60, 120].map((mins) => (
                    <option key={mins} value={mins}>{mins} min/day</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          <div className="ade-ap-actions">
            <button
              type="button"
              className="ade-ap-secondary-btn"
              disabled={responding}
              onClick={onDecline}
              data-testid="apple-plan-decline"
            >
              Not now
            </button>
            <button
              type="button"
              className="ade-ap-primary-btn"
              disabled={responding || !selectedOption}
              onClick={submit}
              data-testid="apple-plan-confirm"
            >
              {responding ? <SpinnerGap size={13} className="ade-spin" /> : null}
              <span>
                {selectedOption ? `Use ${cleanOptionTitle(selectedOption.label)}` : "Continue"}
              </span>
            </button>
          </div>
        </div>
      </div>

      {error ? (
        <div className="ade-ap-error">
          <CardError id="apple-plan-error" message={error} />
        </div>
      ) : null}
    </div>
  );
}

export function ApplePlanReceipt({
  card,
  resolution,
  answers,
}: {
  card: ApplePlanCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <span className="ade-ap-receipt-icon" aria-hidden>
      <DeviceMobile size={13} weight="duotone" />
    </span>
  );

  if (resolution === null) {
    return (
      <CardReceipt
        testId="apple-plan-receipt-open"
        logo={logo}
        state="open"
        name={card.question}
      />
    );
  }

  const accepted = resolution === "accepted";
  const rawPicked = ownQuestionValue(answers, APPLE_PLAN_OPTION_QUESTION_ID);
  const pickedId = Array.isArray(rawPicked) ? rawPicked[0] : rawPicked;
  const matched = card.options.find((opt) => opt.id === pickedId);
  const rawRemember = ownQuestionValue(answers, APPLE_PLAN_REMEMBER_QUESTION_ID);
  const rememberVal = Array.isArray(rawRemember) ? rawRemember[0] : rawRemember;
  const remembered = rememberVal === "lane" || rememberVal === "project" || rememberVal === "yes";

  const after = !accepted
    ? (resolution === "declined" ? "not now" : "closed")
    : matched
      ? `${cleanOptionTitle(matched.label)}${remembered ? " · saved" : ""}`
      : "selected";

  return (
    <CardReceipt
      testId="apple-plan-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name="Apple target"
      after={after}
    />
  );
}
