import { markUnaskedShown } from "../../../onboarding/unaskedBudget";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAccountUserId } from "../../../lib/account";
import { webAnalyticsAllowed } from "../../../webclient/preConnectAnalytics";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChatCircleText, Check } from "@phosphor-icons/react";
import {
  SURVEY_RESPONSE_MAX_LENGTH,
  SURVEY_REWARD_HOURS,
  SURVEY_REWARD_MIN_FEEDBACK_CHARS,
  type ProductSurvey,
  type ProductSurveyAnswer,
  type ProductSurveyBridge,
  type ProductSurveyQuestion,
} from "../../../../shared/types/productSurveys";
import { APP_BANNER_PRIORITY, useAppBanner, useVisibleAppSuggestion, type NoticeAction } from "../../ui/notice";
import { showToast } from "../toast/toastStore";
import { reportQuietFailure } from "../../../lib/quietFailure";
import { openExternalUrl } from "../../../lib/openExternal";
import { BRAND } from "../../../../shared/brand";

const BANNER_ID = "product-survey";
const DISMISS_RETRY_DELAYS_MS = [1_500, 5_000] as const;

/**
 * Deliver a survey dismissal in the background after the card has already closed
 * locally. Retries only the original dismissal event and never touches `send()`.
 */
async function deliverSurveyDismissal(args: {
  bridge: ProductSurveyBridge | undefined;
  shownReceipt: Promise<boolean> | null;
  surveyId: string;
  partiallyCompleted: boolean;
  shownForMs: number | undefined;
}): Promise<void> {
  if (!args.bridge) return;
  const shown = await (args.shownReceipt ?? Promise.resolve(false)).catch(() => false);
  if (!shown) return;
  const payload = {
    kind: "dismissed" as const,
    surveyId: args.surveyId,
    partiallyCompleted: args.partiallyCompleted,
    shownForMs: args.shownForMs,
  };
  for (let attempt = 0; attempt <= DISMISS_RETRY_DELAYS_MS.length; attempt += 1) {
    const result = await args.bridge.record(payload).catch((error: unknown) => {
      if (attempt === DISMISS_RETRY_DELAYS_MS.length) reportQuietFailure("survey", "record_dismissed", error);
      return null;
    });
    if (result?.accepted) return;
    const delayMs = DISMISS_RETRY_DELAYS_MS[attempt];
    if (delayMs == null) return;
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
}

const ANSWER_WRAP: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  marginTop: 2,
  border: 0,
  background: "transparent",
  boxShadow: "none",
  backdropFilter: "none",
  WebkitBackdropFilter: "none",
  overflow: "visible",
};
const CHOICES: CSSProperties = { display: "flex", flexDirection: "column", gap: 6, alignItems: "stretch" };
const RATING: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(36px, 1fr))", gap: 6 };
const RATING_LABELS: CSSProperties = { display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--kit-text-3)" };
const TEXTAREA: CSSProperties = { height: 76, width: "100%", padding: "8px 10px", borderRadius: 10, resize: "none", boxSizing: "border-box" };
const OTHER_INPUT: CSSProperties = { width: "100%", height: 36, borderRadius: 10, boxSizing: "border-box" };
const TITLE_ROW: CSSProperties = { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, minWidth: 0, width: "100%" };
const STEP_NUM: CSSProperties = { flexShrink: 0, fontSize: 11, fontWeight: 500, color: "var(--kit-text-3)" };

function answerButtonStyle(selected: boolean, centered = false): CSSProperties {
  return {
    display: "flex",
    alignItems: "center",
    justifyContent: centered ? "center" : "space-between",
    gap: 8,
    minHeight: 34,
    padding: centered ? "0 10px" : "6px 14px",
    borderRadius: 999,
    border: selected
      ? "1.5px solid var(--project-accent, var(--color-accent))"
      : "1px solid var(--kit-panel-edge)",
    background: selected
      ? "color-mix(in srgb, var(--project-accent, var(--color-accent)) 14%, transparent)"
      : "var(--kit-panel-bg)",
    boxShadow: selected ? "inset 0 1px var(--craft-specular, transparent)" : undefined,
    color: selected ? "var(--color-fg)" : "var(--kit-text-2)",
    fontFamily: "var(--font-sans)",
    fontSize: 12.5,
    fontWeight: selected ? 600 : 500,
    lineHeight: 1.35,
    textAlign: centered ? "center" : "left",
    whiteSpace: "normal",
    cursor: "pointer",
  };
}

function ratingValues(question: Extract<ProductSurveyQuestion, { type: "rating" }>): number[] {
  return Array.from({ length: question.max - question.min + 1 }, (_, index) => question.min + index);
}

/**
 * One in-app survey, a question at a time, in the corner card the
 * situational suggestions use (`docs/design/notices.md`, Suggestions). It sits
 * one band behind real suggestions, so a suggestion that claims the corner
 * goes first, and it is recorded as shown only once it is actually on screen.
 * "Not now" is the dismissal. Loaded lazily by `SurveyHost`, and only when
 * the main process offered a survey.
 */
export default function SurveyCard({
  survey,
  onDone,
}: {
  survey: ProductSurvey;
  onDone: () => void;
}): null {
  const bridge = window.ade?.analytics?.surveys;
  const [step, setStep] = useState(0);
  const [choices, setChoices] = useState<Record<string, ProductSurveyAnswer>>({});
  /** Whether each question has an answer the person can send. */
  const [filled, setFilled] = useState<Record<string, boolean>>({});
  // Typed text stays in refs: a keystroke must not re-register the card.
  const texts = useRef<Record<string, string>>({});
  const otherTexts = useRef<Record<string, string>>({});
  const shownReceipt = useRef<Promise<boolean> | null>(null);
  const [retry, setRetry] = useState(false);
  const shownRef = useRef(false);
  // Time on screen only: a suggestion with a higher priority can take the
  // corner for a while, and that time is not time the person had the card.
  const onScreenSinceRef = useRef<number | null>(null);
  const onScreenMsRef = useRef(0);
  const shownForMs = (): number | undefined => {
    if (!shownRef.current) return undefined;
    const current = onScreenSinceRef.current == null ? 0 : performance.now() - onScreenSinceRef.current;
    return Math.round(onScreenMsRef.current + current);
  };
  // The card ends once: a send holds it (no dismissal, no second send) until
  // the answer is saved, and gives it back when the send fails.
  const phaseRef = useRef<"open" | "sending" | "done">("open");
  const [sending, setSending] = useState(false);
  const moveTo = useCallback((phase: "open" | "sending" | "done") => {
    if (phaseRef.current === "done") return;
    phaseRef.current = phase;
    setSending(phase === "sending");
  }, []);
  const question = survey.questions[step];
  const last = step === survey.questions.length - 1;

  const visible = useVisibleAppSuggestion();
  const onScreen = visible?.model.id === BANNER_ID;
  useEffect(() => {
    if (!onScreen) return undefined;
    onScreenSinceRef.current = performance.now();
    if (!shownRef.current) {
      shownRef.current = true;
      shownReceipt.current = bridge?.record({ kind: "shown", surveyId: survey.id })
        .then(({ accepted }) => { if (accepted) markUnaskedShown(); else onDone(); return accepted; })
        .catch((error: unknown) => {
          reportQuietFailure("survey", "record_shown", error);
          onDone();
          return false;
        }) ?? null;
    }
    return () => {
      if (onScreenSinceRef.current != null) onScreenMsRef.current += performance.now() - onScreenSinceRef.current;
      onScreenSinceRef.current = null;
    };
  }, [bridge, onDone, onScreen, survey.id]);

  const setFilledFor = useCallback((id: string, value: boolean) => {
    setFilled((current) => (current[id] === value ? current : { ...current, [id]: value }));
  }, []);

  const otherLabel = (q: ProductSurveyQuestion): string | null =>
    (q.type === "single_choice" || q.type === "multiple_choice") && q.hasOpenChoice ? q.choices[q.choices.length - 1] ?? null : null;

  const isFilled = useCallback((q: ProductSurveyQuestion, answer: ProductSurveyAnswer | undefined): boolean => {
    const other = otherLabel(q);
    const otherOk = (otherTexts.current[q.id] ?? "").trim().length > 0;
    if (q.type === "single_choice") return typeof answer === "string" && (answer !== other || otherOk);
    if (q.type === "multiple_choice") return Array.isArray(answer) && answer.length > 0 && (!other || !answer.includes(other) || otherOk);
    return answer != null;
  }, []);

  const finish = useCallback(() => {
    if (phaseRef.current === "done") return;
    moveTo("done");
    onDone();
  }, [moveTo, onDone]);

  const accountUserId = useAccountUserId();
  const initialUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (initialUserIdRef.current === undefined) {
      initialUserIdRef.current = accountUserId;
      return;
    }
    if (initialUserIdRef.current !== accountUserId) finish();
  }, [accountUserId, finish]);

  useEffect(() => {
    const checkConsent = () => {
      if (phaseRef.current === "done") return;
      if (isWebClientMode() && !webAnalyticsAllowed()) {
        finish();
        return;
      }
      const getStatus = window.ade?.analytics?.getStatus;
      if (!getStatus) return;
      void getStatus().then((status) => {
        if (status && status.enabled === false) finish();
      }).catch((error: unknown) => reportQuietFailure("survey", "consent_check", error));
    };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === "ade:web-product-analytics-enabled") checkConsent();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", checkConsent);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", checkConsent);
    };
  }, [finish]);

  const dismiss = useCallback(() => {
    if (phaseRef.current !== "open") return;
    const partiallyCompleted = step > 0 || Object.values(filled).some(Boolean);
    const dwellMs = shownForMs();
    finish();
    void deliverSurveyDismissal({
      bridge,
      shownReceipt: shownReceipt.current,
      surveyId: survey.id,
      partiallyCompleted,
      shownForMs: dwellMs,
    });
  }, [bridge, filled, finish, step, survey.id]);

  const send = useCallback(async (override: Record<string, ProductSurveyAnswer> = {}) => {
    if (phaseRef.current !== "open") return;
    if (isWebClientMode() && !webAnalyticsAllowed()) {
      finish();
      return;
    }
    const answers: Record<string, ProductSurveyAnswer> = {};
    for (const q of survey.questions) {
      const other = otherLabel(q);
      const otherText = (otherTexts.current[q.id] ?? "").trim();
      if (q.type === "open") {
        const typed = (texts.current[q.id] ?? "").trim();
        if (typed) answers[q.id] = typed;
      } else if (q.type === "single_choice") {
        const picked = choices[q.id];
        if (typeof picked === "string") answers[q.id] = picked === other ? otherText : picked;
      } else if (q.type === "multiple_choice") {
        const picked = choices[q.id];
        if (Array.isArray(picked) && picked.length > 0) {
          answers[q.id] = picked.map((item) => (item === other ? otherText : item)).filter(Boolean);
        }
      } else if (choices[q.id] != null) {
        answers[q.id] = choices[q.id];
      }
    }
    Object.assign(answers, override);
    moveTo("sending");
    const ended = () => phaseRef.current === "done";
    const shown = await shownReceipt.current;
    // The account or the analytics choice can end the card during this wait: nothing is sent then.
    if (ended()) return;
    if (!shown) {
      moveTo("open");
      return;
    }
    const result = await bridge?.record({ kind: "sent", surveyId: survey.id, answers, shownForMs: shownForMs() }).catch((error: unknown) => {
      reportQuietFailure("survey", "record_sent", error);
      return null;
    });
    if (ended()) return;
    // Thank the person only for an answer that left; otherwise keep the card so they can try again.
    if (!result?.accepted) {
      const consentStillOn = !isWebClientMode() || webAnalyticsAllowed();
      const desktopStatus = await window.ade?.analytics?.getStatus?.().catch((error: unknown) => {
        reportQuietFailure("survey", "consent_check_after_send", error);
        return null;
      });
      if (!consentStillOn || desktopStatus?.enabled === false) {
        finish();
        return;
      }
      if (ended()) return;
      setRetry(true);
      moveTo("open");
      return;
    }
    const rewarded = result.reward?.status === "granted" && result.reward.hours > 0;
    showToast({
      tone: "success",
      title: rewarded
        ? `Thanks! +${result.reward!.hours} free ${BRAND.CLOUD_NAME} hours added`
        : "Thanks for telling us",
      message: `Your answer goes straight to the people building ${BRAND.NAME}.`,
    });
    finish();
  }, [bridge, choices, finish, moveTo, survey]);

  const pick = useCallback((q: ProductSurveyQuestion, value: string) => {
    if (phaseRef.current !== "open") return;
    let next: ProductSurveyAnswer = value;
    if (q.type === "multiple_choice") {
      const list = Array.isArray(choices[q.id]) ? choices[q.id] as string[] : [];
      next = list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
    }
    setChoices({ ...choices, [q.id]: next });
    setFilledFor(q.id, isFilled(q, next));
    if (step === 0 && (q.type === "rating" || (q.type === "single_choice" && value !== otherLabel(q)))) {
      if (last) void send({ [q.id]: value });
      else setStep(1);
    }
  }, [choices, isFilled, last, send, setFilledFor, step]);

  const advance = useCallback(() => {
    if (last) void send();
    else setStep((current) => current + 1);
  }, [last, send]);

  const extra = useMemo(() => {
    if (!question) return null;
    const answer = choices[question.id];
    if (question.type === "open") {
      return (
        <div style={ANSWER_WRAP}>
          <textarea
            key={question.id}
            className="kit-input"
            style={TEXTAREA}
            maxLength={SURVEY_RESPONSE_MAX_LENGTH}
            placeholder={isWebClientMode() ? "Share a quick note" : `Share a quick note (${SURVEY_REWARD_MIN_FEEDBACK_CHARS}+ chars for +${SURVEY_REWARD_HOURS} free ${BRAND.CLOUD_NAME} hours)`}
            aria-label={question.question}
            defaultValue={texts.current[question.id] ?? ""}
            onChange={(event) => {
              texts.current[question.id] = event.target.value;
              setFilledFor(question.id, event.target.value.trim().length > 0);
            }}
          />
        </div>
      );
    }
    if (question.type === "rating") {
      return (
        <div className="kit-card" data-float="true" style={ANSWER_WRAP}>
          <div role="radiogroup" aria-label={question.question} style={RATING}>
            {ratingValues(question).map((value) => {
              const selected = answer === String(value);
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="kit-num"
                  style={answerButtonStyle(selected, true)}
                  onClick={() => pick(question, String(value))}
                >
                  {value}
                </button>
              );
            })}
          </div>
          {question.lowerBoundLabel || question.upperBoundLabel ? (
            <div style={RATING_LABELS}>
              <span>{question.lowerBoundLabel}</span>
              <span>{question.upperBoundLabel}</span>
            </div>
          ) : null}
        </div>
      );
    }
    if (question.type === "single_choice" || question.type === "multiple_choice") {
      const multiple = question.type === "multiple_choice";
      const other = otherLabel(question);
      const otherPicked = other != null && (multiple ? Array.isArray(answer) && answer.includes(other) : answer === other);
      return (
        <div className="kit-card" data-float="true" style={ANSWER_WRAP}>
          <div
            role={multiple ? "group" : "radiogroup"}
            aria-label={question.question}
            style={CHOICES}
          >
            {question.choices.map((choice) => {
              const checked = multiple ? Array.isArray(answer) && answer.includes(choice) : answer === choice;
              return (
                <button
                  key={choice}
                  type="button"
                  role={multiple ? "checkbox" : "radio"}
                  aria-checked={checked}
                  style={answerButtonStyle(checked)}
                  onClick={() => pick(question, choice)}
                >
                  <span>{choice}</span>
                  {checked ? (
                    <Check size={14} weight="bold" style={{ flexShrink: 0, color: "var(--project-accent, var(--color-accent))" }} aria-hidden />
                  ) : null}
                </button>
              );
            })}
          </div>
          {otherPicked ? (
            <input
              key={`${question.id}:other`}
              className="kit-input"
              style={OTHER_INPUT}
              maxLength={SURVEY_RESPONSE_MAX_LENGTH}
              placeholder="Tell us more"
              aria-label={other ?? "Other"}
              defaultValue={otherTexts.current[question.id] ?? ""}
              onChange={(event) => {
                otherTexts.current[question.id] = event.target.value;
                setFilledFor(question.id, isFilled(question, answer));
              }}
            />
          ) : null}
        </div>
      );
    }
    return null;
  }, [choices, isFilled, pick, question, setFilledFor]);

  const actions = useMemo((): NoticeAction[] => {
    if (!question) return [];
    const primaryLabel = retry ? "Retry" : question.buttonText ?? (last ? "Send" : "Next");
    const primary: NoticeAction = question.type === "link"
      ? {
          label: question.buttonText ?? "Open",
          variant: "solid",
          disabled: !question.link,
          busy: sending,
          onClick: () => {
            if (phaseRef.current !== "open") return;
            if (question.link) openExternalUrl(question.link);
            if (last) void send({ [question.id]: "link clicked" });
            else {
              setChoices((current) => ({ ...current, [question.id]: "link clicked" }));
              setStep((current) => current + 1);
            }
          },
        }
      : {
          label: primaryLabel,
          variant: "solid",
          disabled: !question.optional && !filled[question.id],
          busy: sending,
          onClick: advance,
        };
    return [primary, { label: "Not now", variant: "secondary", title: "Hide this question", disabled: sending, onClick: dismiss }];
  }, [advance, dismiss, filled, last, question, retry, send, sending]);

  // One element until the question changes: this card also reads the banner
  // store, so a new element on each render would update the store without end.
  const title = useMemo(() => (question ? (
    <span style={TITLE_ROW}>
      <span>{question.question}</span>
      {survey.questions.length > 1 ? (
        <span className="kit-num" style={STEP_NUM}>
          {step + 1} of {survey.questions.length}
        </span>
      ) : null}
    </span>
  ) : null), [question, step, survey.questions.length]);
  const icon = useMemo(() => <ChatCircleText size={20} weight="duotone" />, []);
  const hasOpenQuestion = useMemo(() => survey.questions.some((q) => q.type === "open"), [survey.questions]);
  const desktopRewardHint = !isWebClientMode() && hasOpenQuestion
    ? `+${SURVEY_REWARD_HOURS} free ${BRAND.CLOUD_NAME} hours for a short note`
    : null;
  const detailText = retry
    ? "Could not save your response. Try again."
    : question?.description ?? desktopRewardHint ?? undefined;

  useAppBanner(
    question
      ? {
          id: BANNER_ID,
          tone: "accent",
          icon,
          eyebrow: null,
          ariaLabel: question.question,
          title,
          detail: detailText,
          extra,
          actions,
        }
      : null,
    // One band behind situational suggestions: a suggestion that wants the
    // corner gets it, and the survey waits its turn.
    { placement: "suggestion", priority: APP_BANNER_PRIORITY.default },
  );

  return null;
}
