import type { ProductSurvey, ProductSurveyEventInput } from "../../../desktop/src/shared/types/productSurveys";
export { SURVEY_ID, parseSurveysResponse, validateSurveyAnswers } from "../../../desktop/src/shared/surveyPolicy";

export const OFFER_PATH = "/account/surveys/offer";
export const EVENT_PATH = "/account/surveys/event";
export const DAY = 86_400_000;
export type SurveyOfferRequest = {
  consent: true;
  launchId: string;
  history?: { accountHash: string; shownSurveyIds: string[]; lastShownAtMs: number };
};
export type SurveyOffer = { offerId: string; expiresAt: number; survey: ProductSurvey };
export type SurveyEvent = ProductSurveyEventInput & { offerId: string; eventId: string; consent: true };
export type Receipt = { accepted: true; eventId: string; acceptedAt: number };
