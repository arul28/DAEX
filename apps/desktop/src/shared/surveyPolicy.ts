import { scrubFreeTextThenCut } from "./sentry/scrub";
import { localDayKey, localDayStart } from "../main/services/usage/localDay";
import { SURVEY_RESPONSE_MAX_LENGTH, ADE_SURVEY_KEYS, type AdeSurveyKey, type ProductSurvey,
  type ProductSurveyAnswer, type ProductSurveyQuestion, type ProductSurveyBridge, type ProductSurveyEventInput } from "./types/productSurveys";
import type { SurveyOffer, Receipt } from "../../../account-directory/src/surveys/contract";

/**
 * The person's own words, which they chose to send. Secrets, email addresses
 * and absolute paths are removed before the text is cut at `maxLength`, so one
 * that crosses the cut goes whole ({@link scrubFreeTextThenCut}).
 */
export function scrubSurveyText(value: unknown, maxLength = SURVEY_RESPONSE_MAX_LENGTH): string | null {
  if (typeof value !== "string") return null;
  return scrubFreeTextThenCut(value.trim(), maxLength).slice(0, maxLength) || null;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
export const SURVEY_FETCH_INTERVAL_MS = DAY_MS;
/** At most one survey per install in this window. */
export const SURVEY_GLOBAL_COOLDOWN_MS = 21 * DAY_MS;
const PMF_WINDOW_DAYS = 28;
const PMF_MIN_ACTIVE_DAYS = 7;
const RETURNING_MIN_GAP_MS = 10 * DAY_MS;
const EARLY_MIN_DAYS = 3;
const EARLY_MAX_DAYS = 10;
const EARLY_MAX_ACTIVE_DAYS = 2;

const MAX_SURVEYS_KEPT = 20;
const MAX_QUESTIONS = 10;
const MAX_CHOICES = 20;
export const FETCH_TIMEOUT_MS = 5_000;
/**
 * The PostHog feature flag that is on for everyone but ADE's own team (person
 * property `is_internal`). An install cannot know that its account is a team
 * account; PostHog does. Its only use; `docs/analytics/README.md` lists it.
 */
export const SURVEY_REAL_USER_FLAG = "surveys-real-users";
export const SURVEY_ID = /^[A-Za-z0-9-]{1,64}$/;
const SURVEY_NAME_KEY = /^\s*\[ade:([a-z]+)\]/i;
/** `returning` is only true on the launch that ends the gap, so it goes first. */
const KEY_PRIORITY: readonly AdeSurveyKey[] = ["returning", "early", "pmf"];

/** What eligibility reads. Pure data, so it can be simulated. */
export type SurveyLocalHistory = {
  /** Launches with analytics on, this one included. */
  launchCount: number;
  firstSeenAtMs: number;
  /** Machine-local days ADE was launched or focused (`YYYY-MM-DD`). */
  activeDays: string[];
  /** The last activity before this launch, or null when there was none. */
  previousActiveAtMs: number | null;
  shownSurveyIds: string[];
  lastShownAtMs: number | null;
};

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

const RAW_SURVEY_FIELDS = ["id", "name", "type", "start_date", "end_date", "current_iteration"] as const;
const RAW_QUESTION_FIELDS = [
  "id", "type", "question", "description", "descriptionContentType", "optional", "buttonText",
  "scale", "lowerBoundLabel", "upperBoundLabel", "choices", "hasOpenChoice", "link",
] as const;

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const field of fields) if (source[field] !== undefined) out[field] = source[field];
  return out;
}

/** The ADE `api` surveys in a `/api/surveys/` answer, cut to the fields ADE reads, for the disk cache. */
export function slimSurveysForCache(body: unknown): unknown[] {
  const list = body && typeof body === "object" && Array.isArray((body as { surveys?: unknown }).surveys)
    ? (body as { surveys: unknown[] }).surveys
    : [];
  return list
    .filter((raw) => {
      const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
      return value?.type === "api" && surveyKeyFromName(value.name) != null;
    })
    .slice(0, MAX_SURVEYS_KEPT)
    .map((raw) => ({
      ...pick(raw, RAW_SURVEY_FIELDS),
      questions: Array.isArray((raw as { questions?: unknown }).questions)
        ? ((raw as { questions: unknown[] }).questions).slice(0, MAX_QUESTIONS + 1).map((question) => pick(question, RAW_QUESTION_FIELDS))
        : [],
    }));
}

function activeDaysWithin(history: SurveyLocalHistory, nowMs: number, days: number): number {
  const today = localDayStart(localDayKey(nowMs));
  if (!today) return 0;
  const oldest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1)).getTime();
  return new Set(history.activeDays.filter((day) => {
    const start = localDayStart(day)?.getTime();
    return start != null && start >= oldest && start <= today.getTime();
  })).size;
}

/**
 * Which survey keys this install qualifies for right now, most urgent first.
 * Empty in the first session and inside the 21-day cooldown, which is what
 * lets ADE skip the network entirely.
 */
export function eligibleSurveyKeys(history: SurveyLocalHistory, nowMs: number): AdeSurveyKey[] {
  if (history.launchCount <= 1) return [];
  if (history.lastShownAtMs != null && nowMs - history.lastShownAtMs < SURVEY_GLOBAL_COOLDOWN_MS) return [];
  const keys: AdeSurveyKey[] = [];
  if (history.previousActiveAtMs != null && nowMs - history.previousActiveAtMs >= RETURNING_MIN_GAP_MS) {
    keys.push("returning");
  }
  const daysSinceFirst = Math.floor((nowMs - history.firstSeenAtMs) / DAY_MS);
  if (
    daysSinceFirst >= EARLY_MIN_DAYS
    && daysSinceFirst <= EARLY_MAX_DAYS
    && new Set(history.activeDays).size <= EARLY_MAX_ACTIVE_DAYS
  ) {
    keys.push("early");
  }
  if (activeDaysWithin(history, nowMs, PMF_WINDOW_DAYS) >= PMF_MIN_ACTIVE_DAYS) keys.push("pmf");
  return KEY_PRIORITY.filter((key) => keys.includes(key));
}

/** The one survey to offer now, or null. Never a survey this install already saw. */
export function pickEligibleSurvey(args: {
  surveys: readonly ProductSurvey[];
  history: SurveyLocalHistory;
  nowMs: number;
}): ProductSurvey | null {
  const shown = new Set(args.history.shownSurveyIds);
  for (const key of eligibleSurveyKeys(args.history, args.nowMs)) {
    const survey = args.surveys.find((candidate) => candidate.key === key && !shown.has(candidate.id));
    if (survey) return survey;
  }
  return null;
}

/**
 * Answers checked against the survey that was shown: a rating inside its
 * scale, choices from its list (or the person's own words where the survey
 * has an "Other"), text scrubbed and capped. Null when a required question is
 * missing or an answer does not fit its question.
 */
export function validateSurveyAnswers(
  survey: ProductSurvey,
  answers: unknown,
): Record<string, ProductSurveyAnswer> | null {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const input = answers as Record<string, unknown>;
  if (Object.keys(input).some((key) => !survey.questions.some((q) => q.id === key))) return null;
  const out: Record<string, ProductSurveyAnswer> = Object.create(null);
  for (const question of survey.questions) {
    const raw = Object.prototype.hasOwnProperty.call(input, question.id) ? input[question.id] : undefined;
    if ((typeof raw === "string" && raw.length > SURVEY_RESPONSE_MAX_LENGTH)
      || (Array.isArray(raw) && raw.some((item) => typeof item !== "string" || item.length > SURVEY_RESPONSE_MAX_LENGTH))) return null;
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


export type SurveyTransport = {
  owner: () => string | null;
  enabled: () => boolean;
  post: (path: string, input: object) => Promise<unknown>;
};

// A receipt covers the whole request, including dwell time. Repeat the same
// event verbatim on a lost response. Never persist free text on either client.
export function accountSurveys(transport: SurveyTransport): ProductSurveyBridge {
  const launchId = crypto.randomUUID();
  let offer: SurveyOffer | null = null;
  let owner: string | null = null;
  let shown = false;
  let pending: { input: ProductSurveyEventInput; eventId: string } | null = null;
  return {
    async getEligible() {
      const current = transport.owner();
      if (!current || !transport.enabled()) return null;
      const next = await transport.post("/account/surveys/offer", { launchId, consent: true }) as SurveyOffer | null;
      if (!next?.survey?.questions?.length || next.expiresAt <= Date.now() || !transport.enabled() || transport.owner() !== current) return null;
      owner = current;
      offer = next;
      shown = false;
      pending = null;
      return { ...next.survey, offerExpiresAt: next.expiresAt };
    },
    async record(input) {
      if (!transport.enabled() || !offer || owner !== transport.owner() || offer.survey.id !== input.surveyId ||
        (input.kind === "shown" ? shown || offer.expiresAt <= Date.now() : !shown)) return { accepted: false };
      if (input.kind === "sent") {
        const answers = validateSurveyAnswers(offer.survey, input.answers);
        if (!answers) return { accepted: false };
        input = { ...input, answers };
      }
      if (!pending || pending.input.kind !== input.kind || (input.kind === "sent" && pending.input.kind === "sent"
        && JSON.stringify(input.answers) !== JSON.stringify(pending.input.answers))) {
        pending = { input, eventId: crypto.randomUUID() };
      }
      const attempt = pending;
      const receipt = await transport.post("/account/surveys/event", {
        ...attempt.input, offerId: offer.offerId, eventId: attempt.eventId, consent: true,
      }) as Receipt | null;
      if (!receipt?.accepted || receipt.eventId !== attempt.eventId || pending !== attempt || owner !== transport.owner()) return { accepted: false };
      pending = null;
      if (input.kind === "shown") shown = true;
      else offer = null;
      return { accepted: true };
    },
  };
}
