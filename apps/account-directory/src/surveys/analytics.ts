import { sanitizeSurveyEventProperties } from "../../../desktop/src/main/services/analytics/surveyAnalyticsPolicy";
import type { ProductSurvey } from "../../../desktop/src/shared/types/productSurveys";
import type { CloudEnv } from "../cloud/store";
import { accountDistinctId, uuidFromSeed } from "../sinkUtils";
import { DAY, parseSurveysResponse, validateSurveyAnswers, type SurveyEvent } from "./contract";

type Target = { host: string; token: string; distinctId: string };
const init = (body: object) => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  // Workers throw on redirect: "error"; a 3xx falls through as !response.ok.
  redirect: "manual" as const,
});

export async function surveyTarget(env: CloudEnv, userId: string): Promise<Target | null> {
  const token = env.POSTHOG_PROJECT_TOKEN?.trim();
  if (!token) return null;
  const host = (env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
  const distinctId = await accountDistinctId(userId);
  const response = await fetch(host + "/flags/?v=2", init({ api_key: token, distinct_id: distinctId, geoip_disable: true }));
  if (!response.ok) return null;
  const flags = await response.json() as { flags?: Record<string, { enabled?: boolean }> };
  return flags.flags?.["surveys-real-users"]?.enabled === true ? { token, host, distinctId } : null;
}

let cached: { host: string; token: string; until: number; body: unknown } | null = null;
export async function catalog({ host, token }: Target, now: number) {
  if (!cached || cached.host !== host || cached.token !== token || now >= cached.until) {
    const url = host + "/api/surveys";
    const query = "?token=" + encodeURIComponent(token);
    let res = await fetch(url + "/" + query, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (res.status === 404) res = await fetch(url + query, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error("Survey catalog unavailable");
    cached = { host, token, until: now + DAY, body: await res.json() };
  }
  return parseSurveysResponse(cached.body, now);
}

export function eventProperties(input: SurveyEvent, survey: ProductSurvey, uuid: string) {
  const responses = input.kind === "sent" ? validateSurveyAnswers(survey, input.answers) : undefined;
  if (responses === null) return null;
  const properties = sanitizeSurveyEventProperties(`survey ${input.kind}`, {
    surveyId: survey.id, surveyName: survey.name, iteration: survey.iteration, questions: survey.questions,
    submissionId: uuid, shownForMs: input.kind !== "shown" ? input.shownForMs : undefined,
    partiallyCompleted: input.kind === "dismissed" && input.partiallyCompleted === true,
  });
  if (!properties || !responses) return properties;
  for (const question of survey.questions) {
    const answer = responses[question.id];
    if (answer == null || !/^[A-Za-z0-9-]{1,64}$/.test(question.id)) continue;
    const key = `$survey_response_${question.id}`;
    if (question.type === "rating") properties[key] = Number(answer);
    if (question.type === "single_choice" || question.type === "multiple_choice") {
      const indices = (Array.isArray(answer) ? answer : [answer]).map((item) => question.choices.indexOf(item));
      properties[key] = question.type === "single_choice" ? indices[0] : indices;
    }
  }
  return properties;
}

export const submissionUuid = (userId: string, eventId: string) => uuidFromSeed("account-survey:" + userId + ":" + eventId);

export async function deliver(target: Target, input: SurveyEvent, surface: string, properties: object, uuid: string) {
  const response = await fetch(target.host + "/i/v0/e/", init({
    api_key: target.token, event: "survey " + input.kind, distinct_id: target.distinctId, uuid,
    properties: { ...properties, client: surface, surface, $geoip_disable: true },
  }));
  if (!response.ok) throw new Error("Survey delivery unavailable");
}
