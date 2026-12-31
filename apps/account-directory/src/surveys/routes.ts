import { authenticate } from "../callerToken";
import { isCloudBlocked } from "../cloud/blocks";
import { fail, json, tooManyRequests, UUID_PATTERN, withNoStoreCorsHeaders } from "../cloud/http";
import { reportCloudFailure, takeRequest, type CloudEnv } from "../cloud/store";
import { refuseSignedOutMachine } from "../machineGrants";
import { readBoundedJson } from "../sinkUtils";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "../trustedOrigin";
import { EVENT_PATH, OFFER_PATH, SURVEY_ID, type SurveyEvent, type SurveyOfferRequest } from "./contract";
import { acceptEvent, reserveOffer } from "./store";

const uuid = (value: unknown) => typeof value === "string" && UUID_PATTERN.test(value);
function valid(input: Record<string, unknown>) {
  const { kind, surveyId, answers, shownForMs, partiallyCompleted } = input;
  if (!uuid(input.offerId) || !uuid(input.eventId) || typeof surveyId !== "string" || !SURVEY_ID.test(surveyId)) return false;
  const fields = ["offerId", "eventId", "surveyId", "consent", "kind"];
  if (kind === "sent") {
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;
    fields.push("answers", "shownForMs");
  } else if (kind === "dismissed") {
    if (partiallyCompleted != null && typeof partiallyCompleted !== "boolean") return false;
    fields.push("partiallyCompleted", "shownForMs");
  } else if (kind !== "shown") return false;
  if (shownForMs != null && (typeof shownForMs !== "number" || !Number.isFinite(shownForMs) || shownForMs < 0)) return false;
  return Object.keys(input).every((key) => fields.includes(key));
}

export async function handleSurveyRequest(request: Request, env: CloudEnv & WebClientOriginEnv) {
  const path = new URL(request.url).pathname;
  const origin = matchTrustedWebClientOrigin(request.headers.get("origin"), env);
  if (request.headers.has("origin") && !origin) return fail("origin_not_allowed", "Origin not allowed.", 403);
  if (path !== OFFER_PATH && path !== EVENT_PATH) return fail("not_found", "Survey route not found.", 404);
  if (request.method === "OPTIONS" && origin) return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": origin, "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-ade-correlation-id", vary: "Origin",
  } });
  if (request.method !== "POST") return fail("bad_request", "Use POST.", 405);
  const cors = (r: Response) => withNoStoreCorsHeaders(r, true, origin);
  const caller = await authenticate(request, env);
  if (!caller.ok) return cors(fail("unauthorized", "Sign in to DAEX.", 401));
  const userId = caller.userId;
  const signedOut = await refuseSignedOutMachine(request, userId, env);
  if (signedOut) return cors(signedOut);
  const surface = origin ? "web" : "desktop";
  const offer = path === OFFER_PATH;
  const now = Date.now();
  try {
    if (!await takeRequest(env, userId, "surveys", now)) {
      return cors(tooManyRequests("Too many survey requests. Try again in a minute."));
    }
    const body = await readBoundedJson(request, 96 * 1024);
    if (!body || (offer ? !uuid(body.launchId) : !valid(body))) return cors(fail("bad_request", "Invalid survey request.", 400));
    if (body.consent !== true
      || await env.DB.prepare("select 1 from account_erasures where user_id = ?").bind(userId).first()
      || await isCloudBlocked(env, userId)) {
      return cors(offer ? json(null) : fail("survey_disabled", "Feedback is unavailable.", 403));
    }
    return cors(offer ? json(await reserveOffer(env, userId, surface, body as SurveyOfferRequest, now))
      : await acceptEvent(env, userId, surface, body as SurveyEvent, now));
  } catch {
    // Privacy invariant: never include survey text or answers in Sentry telemetry.
    reportCloudFailure(
      "surveys.request_failed",
      { surface: "worker", component: "account-surveys", code: offer ? "offer_failed" : "event_failed" },
      "surveys",
    );
    return cors(offer ? json(null) : fail("survey_unavailable", "Try sending your feedback again.", 503));
  }
}
