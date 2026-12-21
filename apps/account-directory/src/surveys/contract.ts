import { ADE_SURVEY_KEYS, type AdeSurveyKey, type ProductSurvey, type ProductSurveyAnswer,
  type ProductSurveyEventInput, type ProductSurveyQuestion } from "../../../desktop/src/shared/types/productSurveys";
import { scrubSurveyText } from "../../../desktop/src/main/services/analytics/surveyAnalyticsPolicy";

export const OFFER_PATH = "/account/surveys/offer";
export const EVENT_PATH = "/account/surveys/event";
export const SURVEY_ID = /^[A-Za-z0-9-]{1,64}$/;
export const DAY = 86_400_000;
export type SurveyOfferRequest = {
  consent: true;
  launchId: string;
  history?: { accountHash: string; shownSurveyIds: string[]; lastShownAtMs: number };
};
export type SurveyOffer = { offerId: string; expiresAt: number; survey: ProductSurvey };
export type SurveyEvent = ProductSurveyEventInput & { offerId: string; eventId: string; consent: true };
export type Receipt = { accepted: true; eventId: string; acceptedAt: number };
const SURVEY_NAME_KEY = /^\s*\[ade:([a-z]+)\]/i;
const MAX_SURVEYS_KEPT = 20;
const MAX_QUESTIONS = 10;
const MAX_CHOICES = 20;

// Runtime-neutral survey rules shared with the Desktop account bridge.
function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function plainText(value: unknown, contentType: unknown, max: number): string | null {
  const raw = text(value, max * 4);
  if (!raw) return null;
  const stripped = contentType === "html"
    ? raw.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    : raw;
  return text(stripped, max);
}

export function surveyKeyFromName(name: unknown): AdeSurveyKey | null {
  if (typeof name !== "string") return null;
  const key = SURVEY_NAME_KEY.exec(name)?.[1]?.toLowerCase();
  return key && (ADE_SURVEY_KEYS as readonly string[]).includes(key) ? key as AdeSurveyKey : null;
}

function parseQuestion(raw: unknown): ProductSurveyQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" && SURVEY_ID.test(value.id) ? value.id : null;
  const question = plainText(value.question, "text", 500);
  if (!id || !question) return null;
  const base = {
    id,
    question,
    description: plainText(value.description, value.descriptionContentType, 1_000),
    optional: value.optional === true,
    buttonText: text(value.buttonText, 40),
  };
  switch (value.type) {
    case "open":
      return { ...base, type: "open" };
    case "rating": {
      const scale = typeof value.scale === "number" && [2, 3, 5, 7, 10].includes(value.scale) ? value.scale : null;
      if (scale == null) return null;
      return {
        ...base,
        type: "rating",
        // PostHog's 10-point scale is NPS: 0 to 10. Every other scale starts at 1.
        min: scale === 10 ? 0 : 1,
        max: scale,
        lowerBoundLabel: text(value.lowerBoundLabel, 60),
        upperBoundLabel: text(value.upperBoundLabel, 60),
      };
    }
    case "single_choice":
    case "multiple_choice": {
      const choices = Array.isArray(value.choices)
        ? [...new Set(value.choices.flatMap((choice) => {
            const safe = text(choice, 200);
            return safe ? [safe] : [];
          }))].slice(0, MAX_CHOICES)
        : [];
      if (choices.length < 2) return null;
      return { ...base, type: value.type, choices, hasOpenChoice: value.hasOpenChoice === true };
    }
    case "link": {
      let link: string | null = null;
      try {
        const parsed = typeof value.link === "string" ? new URL(value.link) : null;
        link = parsed && parsed.protocol === "https:" ? parsed.toString() : null;
      } catch {
        link = null;
      }
      return { ...base, type: "link", link };
    }
    default:
      return null;
  }
}

/**
 * The ADE surveys in PostHog's `/api/surveys/` answer that are live now: type
 * `api`, a recognised `[ade:<key>]` name, started, not ended, and every
 * question one ADE can draw. Anything else is ignored rather than half-shown.
 */
export function parseSurveysResponse(body: unknown, nowMs: number): ProductSurvey[] {
  const list = body && typeof body === "object" && Array.isArray((body as { surveys?: unknown }).surveys)
    ? (body as { surveys: unknown[] }).surveys
    : [];
  const live: Array<ProductSurvey & { startMs: number }> = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const value = raw as Record<string, unknown>;
    if (value.type !== "api") continue;
    const key = surveyKeyFromName(value.name);
    const id = typeof value.id === "string" && SURVEY_ID.test(value.id) ? value.id : null;
    const name = text(value.name, 200);
    if (!key || !id || !name) continue;
    const startMs = typeof value.start_date === "string" ? Date.parse(value.start_date) : Number.NaN;
    if (!Number.isFinite(startMs) || startMs > nowMs) continue;
    const endMs = typeof value.end_date === "string" ? Date.parse(value.end_date) : null;
    if (endMs != null && Number.isFinite(endMs) && endMs <= nowMs) continue;
    const rawQuestions = Array.isArray(value.questions) ? value.questions : [];
    if (rawQuestions.length === 0 || rawQuestions.length > MAX_QUESTIONS) continue;
    const questions = rawQuestions.map(parseQuestion);
    if (questions.some((question) => question == null) || new Set(questions.map((q) => q?.id)).size !== questions.length) continue;
    const iteration = typeof value.current_iteration === "number" && Number.isInteger(value.current_iteration)
      ? value.current_iteration
      : null;
    live.push({ id, name, key, iteration, questions: questions as ProductSurveyQuestion[], startMs });
  }
  return live
    .sort((a, b) => b.startMs - a.startMs)
    .slice(0, MAX_SURVEYS_KEPT)
    .map(({ startMs: _startMs, ...survey }) => survey);
}
export function validateSurveyAnswers(
  survey: ProductSurvey,
  answers: unknown,
): Record<string, ProductSurveyAnswer> | null {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const input = answers as Record<string, unknown>;
  if (Object.keys(input).some((id) => !survey.questions.some((q) => q.id === id))) return null;
  const out: Record<string, ProductSurveyAnswer> = Object.create(null);
  for (const question of survey.questions) {
    const raw = Object.prototype.hasOwnProperty.call(input, question.id) ? input[question.id] : undefined;
    if (typeof raw === "string" && raw.length > 2000 || Array.isArray(raw) && raw.some((item) => typeof item !== "string" || item.length > 2000)) return null;
    const empty = raw == null || raw === "" || (Array.isArray(raw) && raw.length === 0);
    if (empty) {
      if (question.optional || question.type === "link") continue;
      return null;
    }
    switch (question.type) {
      case "open": {
        const safe = scrubSurveyText(raw);
        if (!safe) return null;
        out[question.id] = safe;
        break;
      }
      case "rating": {
        const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
        if (!Number.isInteger(value) || value < question.min || value > question.max) return null;
        out[question.id] = String(value);
        break;
      }
      case "single_choice": {
        if (typeof raw !== "string") return null;
        if (question.choices.includes(raw)) out[question.id] = raw;
        else if (question.hasOpenChoice) {
          const safe = scrubSurveyText(raw);
          if (!safe) return null;
          out[question.id] = safe;
        } else return null;
        break;
      }
      case "multiple_choice": {
        if (!Array.isArray(raw) || raw.length > MAX_CHOICES) return null;
        const picked: string[] = [];
        let openUsed = false;
        for (const item of raw) {
          if (typeof item !== "string") return null;
          if (question.choices.includes(item)) {
            if (!picked.includes(item)) picked.push(item);
          } else if (question.hasOpenChoice && !openUsed) {
            const safe = scrubSurveyText(item);
            if (!safe) return null;
            picked.push(safe);
            openUsed = true;
          } else return null;
        }
        out[question.id] = picked;
        break;
      }
      case "link":
        if (raw !== "link clicked") return null;
        out[question.id] = "link clicked";
        break;
    }
  }
  return out;
}
