import { scrubSurveyText } from "../../../shared/surveyPolicy";
export { scrubSurveyText };
import {
  PRODUCT_SURVEY_EVENTS,
  type ProductSurveyEventPayload,
} from "../../../shared/types/productSurveys";
import type { ProductAnalyticsEventName } from "../../../shared/types/productAnalytics";

/**
 * The survey events' own sanitizer. Their properties are rebuilt from a
 * main-process payload here, never passed through the allowlists in
 * `productAnalyticsPolicy.ts`.
 */

const SURVEY_EVENT_SET: ReadonlySet<string> = new Set(PRODUCT_SURVEY_EVENTS);
const SURVEY_ID_VALUE = /^[A-Za-z0-9-]{1,64}$/;
const SURVEY_NAME_PREFIX = /^\[ade:[a-z]+\]/i;
const MAX_SURVEY_QUESTIONS = 10;

export function isSurveyAnalyticsEvent(event: ProductAnalyticsEventName): boolean {
  return SURVEY_EVENT_SET.has(event);
}

/** Emit identifiers and lifecycle facts only. Survey wording and answers are private. */
export function sanitizeSurveyEventProperties(
  event: ProductAnalyticsEventName,
  payload: ProductSurveyEventPayload | undefined,
): Record<string, unknown> | null {
  if (!isSurveyAnalyticsEvent(event) || !payload || typeof payload !== "object") return null;
  if (typeof payload.surveyId !== "string" || !SURVEY_ID_VALUE.test(payload.surveyId)) return null;
  const name = scrubSurveyText(payload.surveyName, 200);
  if (!name || !SURVEY_NAME_PREFIX.test(name)) return null;
  const properties: Record<string, unknown> = {
    $survey_id: payload.surveyId,
  };
  if (typeof payload.iteration === "number" && Number.isInteger(payload.iteration) && payload.iteration > 0) {
    properties.$survey_iteration = Math.min(payload.iteration, 10_000);
  }
  if (event === "survey shown") return properties;

  properties.$survey_questions = (Array.isArray(payload.questions) ? payload.questions : [])
    .slice(0, MAX_SURVEY_QUESTIONS)
    .filter((question) => typeof question?.id === "string" && SURVEY_ID_VALUE.test(question.id))
    .map(({ id }) => ({ id }));
  // Measured by the window, so it does not depend on when main got each call:
  // a "shown" and a "dismissed" one millisecond apart (2026-11-09) could not
  // be told from a stalled main process delivering both at once.
  if (typeof payload.shownForMs === "number" && Number.isFinite(payload.shownForMs) && payload.shownForMs >= 0) {
    properties.shown_for_ms = Math.min(Math.round(payload.shownForMs), 24 * 60 * 60 * 1_000);
  }
  if (event === "survey dismissed") {
    properties.$survey_partially_completed = payload.partiallyCompleted === true;
    return properties;
  }

  if (typeof payload.submissionId !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.submissionId)) return null;
  properties.$survey_submission_id = payload.submissionId.toLowerCase();
  properties.$survey_completed = payload.completed !== false;
  return properties;
}
