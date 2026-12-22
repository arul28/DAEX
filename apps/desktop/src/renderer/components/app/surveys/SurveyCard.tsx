import { markUnaskedShown } from "../../../onboarding/unaskedBudget";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAccountUserId } from "../../../lib/account";
import { webAnalyticsAllowed } from "../../../webclient/preConnectAnalytics";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChatCircleText } from "@phosphor-icons/react";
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
    const result = await args.bridge.record(payload).catch(() => null);
    if (result?.accepted) return;
    const delayMs = DISMISS_RETRY_DELAYS_MS[attempt];
    if (delayMs == null) return;
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
}

/** Layout only: the kit classes own colour and type. */
const STACK: CSSProperties = { display: "flex", flexDirection: "column", gap: 6, marginTop: 2 };
const CHOICES: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "stretch" };
const CHOICE_BUTTON: CSSProperties = { height: "auto", minHeight: 24, padding: "3px 8px", textAlign: "left", whiteSpace: "normal" };
const RATING: CSSProperties = { display: "flex", flexWrap: "wrap", justifyContent: "space-between" };
const RATING_LABELS: CSSProperties = { display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--kit-text-3)" };
const TEXTAREA: CSSProperties = { height: 72, width: "100%", padding: "6px 10px", resize: "none", boxSizing: "border-box" };
const OTHER_INPUT: CSSProperties = { width: "100%", boxSizing: "border-box" };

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
  const doneRef = useRef(false);
  const sendingRef = useRef(false);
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
        .catch(() => { onDone(); return false; }) ?? null;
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
    doneRef.current = true;
    onDone();
  }, [onDone]);

  const accountUserId = useAccountUserId();
  const initialUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (initialUserIdRef.current === undefined) {
      initialUserIdRef.current = accountUserId;
      return;
    }
    if (initialUserIdRef.current !== accountUserId && !doneRef.current) {
      finish();
    }
  }, [accountUserId, finish]);

  useEffect(() => {
    const checkConsent = () => {
      if (doneRef.current) return;
      if (isWebClientMode() && !webAnalyticsAllowed()) {
        finish();
        return;
      }
      const getStatus = window.ade?.analytics?.getStatus;
      if (!getStatus) return;
      void getStatus().then((status) => {
        if (!doneRef.current && status && status.enabled === false) {
          finish();
        }
      }).catch(() => {});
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
    if (doneRef.current) return;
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
    if (doneRef.current || sendingRef.current) return;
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
    sendingRef.current = true;
    if (!await shownReceipt.current) {
      sendingRef.current = false;
      return;
    }
    const result = await bridge?.record({ kind: "sent", surveyId: survey.id, answers, shownForMs: shownForMs() }).catch(() => null);
    sendingRef.current = false;
    if (doneRef.current) return;
    // Thank the person only for an answer that left; otherwise keep the card so they can try again.
    if (!result?.accepted) {
      const consentStillOn = !isWebClientMode() || webAnalyticsAllowed();
      const desktopStatus = await window.ade?.analytics?.getStatus?.().catch(() => null);
      if (!consentStillOn || desktopStatus?.enabled === false) {
        finish();
        return;
      }
      setRetry(true);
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
  }, [bridge, choices, finish, survey]);

  const pick = useCallback((q: ProductSurveyQuestion, value: string) => {
    if (sendingRef.current || doneRef.current) return;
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
        <div style={STACK}>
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
        <div style={STACK}>
          <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label={question.question} style={RATING}>
            {ratingValues(question).map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={answer === String(value)}
                onClick={() => pick(question, String(value))}
              >
                {value}
              </button>
            ))}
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
        <div style={STACK}>
          <div
            className="kit-seg"
            data-case="sentence"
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
                  style={CHOICE_BUTTON}
                  onClick={() => pick(question, choice)}
                >
                  {choice}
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
          onClick: () => {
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
          onClick: advance,
        };
    return [primary, { label: "Not now", variant: "secondary", title: "Hide this question", onClick: dismiss }];
  }, [advance, dismiss, filled, last, question, retry, send]);

  const icon = useMemo(() => <ChatCircleText size={21} weight="duotone" />, []);
  const hasOpenQuestion = useMemo(() => survey.questions.some((q) => q.type === "open"), [survey.questions]);
  const rewardSuffix = !isWebClientMode() && hasOpenQuestion ? ` · +${SURVEY_REWARD_HOURS} free Cloud hrs` : "";

  useAppBanner(
    question
      ? {
          id: BANNER_ID,
          tone: "accent",
          icon,
          eyebrow: survey.questions.length > 1
            ? `Quick question · ${step + 1} of ${survey.questions.length}${rewardSuffix}`
            : `Quick question${rewardSuffix}`,
          title: question.question,
          detail: retry ? "Could not save your response. Try again." : question.description ?? undefined,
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
