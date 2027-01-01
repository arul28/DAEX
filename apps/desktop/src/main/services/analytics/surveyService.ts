import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { CloudSurveyRewardRequest } from "../../../../../account-directory/src/cloud/contract";
import type { Logger } from "../logging/logger";
import { safeJsonParse, writeTextAtomic } from "../shared/utils";
import { localDayKey, localDayStart } from "../usage/localDay";
import {
  ADE_SURVEY_KEYS, type AdeSurveyKey,
  type ProductSurvey,
  type ProductSurveyBridge,
  type ProductSurveyEventInput,
  type ProductSurveyEventResult,
  type ProductSurveyRewardOutcome,
} from "../../../shared/types/productSurveys";
import type { ProductAnalyticsService } from "./productAnalyticsService";
import { resolveProductAnalyticsEndpoint } from "./productAnalyticsService";
import { accountSurveys, eligibleSurveyKeys, parseSurveysResponse, pickEligibleSurvey, slimSurveysForCache, validateSurveyAnswers,
  SURVEY_GLOBAL_COOLDOWN_MS, SURVEY_ID, SURVEY_REAL_USER_FLAG, SURVEY_FETCH_INTERVAL_MS, FETCH_TIMEOUT_MS, type SurveyLocalHistory } from "../../../shared/surveyPolicy";
export { eligibleSurveyKeys, parseSurveysResponse, pickEligibleSurvey, slimSurveysForCache, validateSurveyAnswers, surveyKeyFromName,
  SURVEY_GLOBAL_COOLDOWN_MS, SURVEY_FETCH_INTERVAL_MS, type SurveyLocalHistory } from "../../../shared/surveyPolicy";

/**
 * In-app surveys without posthog-js.
 *
 * PostHog serves the project's active surveys to anyone holding the public
 * project token (`GET /api/surveys/?token=`, the same call posthog-js makes).
 * ADE reads that list at most once a day, keeps only `api` surveys whose name
 * starts with an ADE key (`[ade:pmf]`, `[ade:returning]`, `[ade:early]`), and
 * decides on this computer, from its own small history, whether this install
 * should see one now. Answers go back as PostHog's own survey events through
 * the product analytics service, so its consent, budget and kill switches
 * apply unchanged.
 *
 * Nothing here runs while analytics is off: no history is kept, nothing is
 * fetched, no survey is offered and no event is recorded.
 *
 * The history lives in `<ade>/secrets/product-analytics-surveys.json`: the
 * local days ADE was used (at most 60), the last time it was used, how many
 * times it launched, which surveys it showed, and the cached survey list.
 */

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_ACTIVE_DAYS_KEPT = 60;
const PENDING_REWARD_TTL_MS = 7 * 24 * 60 * 60_000;

type PendingSurveyReward = {
  distinctId: string;
  createdAtMs: number;
  input: ClaimSurveyRewardInput;
};

type SurveyState = {
  version: 1;
  firstSeenAtMs: number;
  launchCount: number;
  activeDays: string[];
  lastActiveAtMs: number | null;
  shown: Record<string, number>;
  accountHash: string | null;
  accountShown: Record<string, number>;
  lastShownAtMs: number | null;
  /** The ADE surveys from the last fetch, slimmed to the fields ADE reads; re-parsed on every read. */
  cache: { fetchedAtMs: number; surveys: unknown[] } | null;
  /** Account-scoped pending reward claim saved when the initial claim failed transiently, retried on next check. */
  pendingReward: PendingSurveyReward | null;
};

function finiteMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function normalizePendingReward(value: unknown, nowMs: number): PendingSurveyReward | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<PendingSurveyReward>;
  const distinctId = typeof raw.distinctId === "string" ? raw.distinctId.trim() : "";
  const createdAtMs = finiteMs(raw.createdAtMs);
  if (!distinctId || createdAtMs == null || nowMs - createdAtMs > PENDING_REWARD_TTL_MS) return null;
  const input = raw.input && typeof raw.input === "object" ? raw.input as Partial<ClaimSurveyRewardInput> : null;
  if (!input || typeof input.surveyId !== "string" || !SURVEY_ID.test(input.surveyId)) return null;
  if (typeof input.surveyKey !== "string" || !(ADE_SURVEY_KEYS as readonly string[]).includes(input.surveyKey)) return null;
  const answeredCount = typeof input.answeredCount === "number" && Number.isInteger(input.answeredCount) && input.answeredCount > 0
    ? input.answeredCount
    : 0;
  if (!answeredCount) return null;
  const openResponses = Array.isArray(input.openResponses)
    ? input.openResponses.filter((entry): entry is string => typeof entry === "string").slice(0, 10)
    : [];
  const shownForMs = finiteMs(input.shownForMs) ?? undefined;
  return {
    distinctId,
    createdAtMs,
    input: {
      surveyId: input.surveyId,
      surveyKey: input.surveyKey as AdeSurveyKey,
      answeredCount,
      openResponses,
      ...(shownForMs !== undefined ? { shownForMs } : {}),
    },
  };
}

function normalizeSurveyState(value: unknown, nowMs: number, firstSeenFallbackMs: () => number | null): SurveyState | null {
  const raw = value && typeof value === "object" ? value as Partial<SurveyState> : {};
  // A busy analytics writer must not turn an existing install into a new one.
  const firstSeenAtMs = finiteMs(raw.firstSeenAtMs) ?? firstSeenFallbackMs();
  if (firstSeenAtMs === null) return null;
  const shown: Record<string, number> = {};
  if (raw.shown && typeof raw.shown === "object") {
    for (const [id, at] of Object.entries(raw.shown)) {
      const atMs = finiteMs(at);
      if (SURVEY_ID.test(id) && atMs != null) shown[id] = atMs;
    }
  }
  const accountHash = typeof raw.accountHash === "string" && /^ade_user_[a-f0-9]{32}$/.test(raw.accountHash) ? raw.accountHash : null;
  const accountShown: Record<string, number> = {};
  if (accountHash) {
    for (const [id, at] of Object.entries(raw.accountShown ?? shown)) {
      const ms = finiteMs(at);
      if (SURVEY_ID.test(id) && ms != null) accountShown[id] = ms;
    }
  }
  return {
    version: 1,
    accountHash,
    accountShown,
    firstSeenAtMs: Math.min(nowMs, firstSeenAtMs),
    launchCount: Math.min(1_000_000, finiteMs(raw.launchCount) ?? 0),
    activeDays: Array.isArray(raw.activeDays)
      ? [...new Set(raw.activeDays.filter((day): day is string => typeof day === "string" && localDayStart(day) != null))]
          .sort()
          .slice(-MAX_ACTIVE_DAYS_KEPT)
      : [],
    lastActiveAtMs: finiteMs(raw.lastActiveAtMs),
    shown,
    lastShownAtMs: finiteMs(raw.lastShownAtMs),
    cache: raw.cache && finiteMs(raw.cache.fetchedAtMs) != null
      ? {
          fetchedAtMs: finiteMs(raw.cache.fetchedAtMs) as number,
          surveys: slimSurveysForCache({ surveys: raw.cache.surveys }),
        }
      : null,
    pendingReward: normalizePendingReward(raw.pendingReward, nowMs),
  };
}

function addActiveDay(state: SurveyState, nowMs: number): void {
  const day = localDayKey(nowMs);
  if (day && !state.activeDays.includes(day)) {
    state.activeDays = [...state.activeDays, day].sort().slice(-MAX_ACTIVE_DAYS_KEPT);
  }
  state.lastActiveAtMs = nowMs;
}

export function defaultSurveyStateFile(productAnalyticsStateFile: string): string {
  return path.join(path.dirname(productAnalyticsStateFile), "product-analytics-surveys.json");
}

export type ClaimSurveyRewardInput = CloudSurveyRewardRequest;

export function createSurveyService(args: {
  stateFilePath: string;
  analytics: Pick<ProductAnalyticsService, "getStatus" | "captureInternal" | "getInstalledAtMs" | "getDistinctId" | "getSurveyRewardIdentity">;
  logger: Pick<Logger, "debug" | "warn">;
  now?: () => number;
  fetchImpl?: typeof fetch;
  endpoint?: () => { token: string; host: string } | null;
  /** Claims earned DAEX Cloud hours on the account server after a survey is accepted. */
  claimReward?: (input: ClaimSurveyRewardInput) => Promise<ProductSurveyRewardOutcome | null>;
}) {
  const now = args.now ?? Date.now;
  const endpoint = args.endpoint ?? (() => resolveProductAnalyticsEndpoint());
  const fetchImpl = args.fetchImpl ?? fetch;
  /** The last activity before this launch, read once when the launch is noted. */
  let previousActiveAtMs: number | null = null;
  let launchNoted = false;
  let lastNotedDay: string | null = null;
  let refresh: Promise<void> | null = null;
  /** One survey per launch, however many windows ask. */
  let offeredThisLaunch = false;
  let offered: ProductSurvey | null = null;
  const sentThisLaunch = new Set<string>();

  const analyticsOn = (): boolean => {
    try {
      return args.analytics.getStatus().effective;
    } catch {
      return false;
    }
  };

  const read = (): SurveyState | null => {
    let rawText: string | null = null;
    try {
      rawText = fs.readFileSync(args.stateFilePath, "utf8");
    } catch {
      rawText = null;
    }
    const nowMs = now();
    return normalizeSurveyState(
      safeJsonParse<unknown>(rawText, {}),
      nowMs,
      () => args.analytics.getInstalledAtMs(),
    );
  };

  const write = (state: SurveyState): void => {
    writeTextAtomic(args.stateFilePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  };

  const update = (mutate: (state: SurveyState) => void): SurveyState | null => {
    try {
      const state = read();
      if (!state) return null;
      mutate(state);
      write(state);
      return state;
    } catch (error) {
      // Without saved history the cooldown and "never twice" cannot hold, so no survey is offered.
      args.logger.warn("product_surveys.state_failed", {
        errorKind: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };

  const history = (state: SurveyState): SurveyLocalHistory => ({
    launchCount: state.launchCount,
    firstSeenAtMs: state.firstSeenAtMs,
    activeDays: state.activeDays,
    previousActiveAtMs,
    shownSurveyIds: Object.keys(state.shown),
    lastShownAtMs: state.lastShownAtMs,
  });

  const recordLaunch = (): void => {
    const saved = update((state) => {
      previousActiveAtMs = state.lastActiveAtMs;
      state.launchCount += 1;
      addActiveDay(state, now());
    });
    if (!saved) return;
    launchNoted = true;
    lastNotedDay = localDayKey(now());
  };

  /** Once per launch, at startup. */
  const noteLaunch = (): void => {
    if (!launchNoted && analyticsOn()) recordLaunch();
  };

  /** On focus, retry an incomplete write but check disabled analytics only once a day. */
  const noteActive = (): void => {
    const day = localDayKey(now());
    if (!day || day === lastNotedDay) return;
    if (!analyticsOn()) {
      lastNotedDay = day;
      return;
    }
    if (!launchNoted) return recordLaunch();
    if (update((state) => addActiveDay(state, now()))) lastNotedDay = day;
  };

  /**
   * One request to PostHog, with no cookie and no referrer, and one time limit
   * that covers the body too: a response whose JSON stalls must not hold the
   * check open. `body` is the JSON of an OK response, else null. The whole
   * result is null when the request could not be made or read (offline,
   * blocked, timed out, not JSON); that is logged as `failureEvent`.
   */
  const postHogJson = async (
    url: string,
    init: RequestInit,
    failureEvent: string,
  ): Promise<{ ok: boolean; status: number; body: unknown } | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: controller.signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      return { ok: response.ok, status: response.status, body: response.ok ? await response.json() : null };
    } catch (error) {
      args.logger.warn(failureEvent, { errorKind: error instanceof Error ? error.name : "unknown" });
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const fetchSurveys = async (target: { token: string; host: string }): Promise<unknown> => {
    // PostHog's own SDK path first; the slashless spelling is its documented alias.
    for (const route of ["/api/surveys/", "/api/surveys"]) {
      // Offline or blocked: try again tomorrow with whatever was cached.
      const response = await postHogJson(
        `${target.host}${route}?token=${encodeURIComponent(target.token)}`,
        { method: "GET", headers: { Accept: "application/json" } },
        "product_surveys.fetch_failed",
      );
      if (!response) continue;
      if (response.ok) return response.body;
      if (response.status !== 404) return null;
    }
    return null;
  };

  /**
   * Whether PostHog says this person may see a survey: the real-user flag,
   * asked with the id this install's events carry. Anything but a clear yes
   * (offline, a refused request, no flag) is a no: a survey that cannot ask
   * could not send its answer either, and a team account must never see one.
   * Each no that is not PostHog's own answer is logged, because it turns
   * surveys off for everyone and nothing else would show it.
   */
  const isRealUser = async (): Promise<boolean> => {
    const target = endpoint();
    const distinctId = args.analytics.getDistinctId();
    if (!target || !distinctId) return false;
    const response = await postHogJson(
      `${target.host}/flags/?v=2`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: target.token, distinct_id: distinctId, geoip_disable: true }),
      },
      "product_surveys.flag_failed",
    );
    if (!response) return false;
    if (!response.ok) {
      args.logger.warn("product_surveys.flag_failed", { status: response.status });
      return false;
    }
    const body = response.body as { flags?: Record<string, { enabled?: unknown } | undefined> } | null;
    const flag = body?.flags?.[SURVEY_REAL_USER_FLAG];
    if (!flag) {
      args.logger.warn("product_surveys.flag_failed", { errorKind: "flag_missing" });
      return false;
    }
    return flag.enabled === true;
  };

  const refreshCache = (): Promise<void> => {
    if (refresh) return refresh;
    const target = endpoint();
    if (!target) return Promise.resolve();
    refresh = (async () => {
      const body = await fetchSurveys(target);
      const nowMs = now();
      const surveys = body == null ? null : slimSurveysForCache(body);
      // A failed fetch still stamps the attempt, so a dead network costs one
      // request a day, not one per launch.
      update((state) => {
        state.cache = { fetchedAtMs: nowMs, surveys: surveys ?? state.cache?.surveys ?? [] };
      });
    })().finally(() => {
      refresh = null;
    });
    return refresh;
  };

  let account: import("../account/accountBridge").AccountBridge | null = null;
  let synced: ProductSurveyBridge | null = null;
  let remoteOffer = false;
  let shownIdentity: ReturnType<ProductAnalyticsService["getSurveyRewardIdentity"]> = null;
  let remoteShownAt: number | null = null;

  // Analytics may identify the account between the offer and the showing.
  // Prefer a fresh locked binding. Only a busy writer can confirm a prior one.
  const remoteRewardIdentity = (owner: string | null) => {
    if (!args.claimReward || !owner) return null;
    let busy = false;
    const current = args.analytics.getSurveyRewardIdentity(() => { busy = true; });
    const identity = busy && shownIdentity?.canQueue(owner) ? shownIdentity : current;
    // A busy writer may have delayed the previous account's identity reset.
    if (identity?.distinctId.startsWith("ade_user_") && identity.distinctId !== owner) return null;
    return identity;
  };

  const currentAccountHash = (status = account?.status()) => {
    const userId = status?.userId?.trim();
    return userId ? "ade_user_" + createHash("sha256").update("ade-product-analytics-account-v1:" + userId).digest("hex").slice(0, 32) : null;
  };

  // A signed-in account can still have an anonymous analytics ID. The
  // recorded showing identifies the owner independently of that ID.
  const matchesShowingOwner = (state: SurveyState, surveyId: string, distinctId: string, owner: string | null): boolean => {
    const shownAt = state.shown[surveyId];
    if (typeof shownAt !== "number") return false;
    if (state.accountShown[surveyId] == null) {
      return owner === null && !distinctId.startsWith("ade_user_");
    }
    return state.accountShown[surveyId] === shownAt
      && owner !== null && state.accountHash === owner
      && (!distinctId.startsWith("ade_user_") || distinctId === state.accountHash);
  };

  const ownsReward = (state: SurveyState, surveyId: string, distinctId: string): boolean => {
    const status = account?.status();
    if (state.accountShown[surveyId] == null) {
      return status?.signedIn === false && matchesShowingOwner(state, surveyId, distinctId, null);
    }
    return status?.signedIn === true && matchesShowingOwner(state, surveyId, distinctId, currentAccountHash(status));
  };

  const retryPendingReward = async (): Promise<void> => {
    if (!args.claimReward) return;
    const state = read();
    if (!state) return;
    const pending = state.pendingReward;
    if (!pending) return;
    if (state.shown[pending.input.surveyId] > pending.createdAtMs) return;
    const identity = args.analytics.getSurveyRewardIdentity();
    const owner = state.accountShown[pending.input.surveyId] == null ? null : state.accountHash;
    if (!identity || !identity.canRetry(pending.distinctId, owner) || pending.createdAtMs < identity.enabledSinceMs
      || !ownsReward(state, pending.input.surveyId, pending.distinctId)) return;
    try {
      const outcome = await args.claimReward(pending.input);
      if (outcome && outcome.status !== "unavailable") {
        update((current) => {
          if (current.pendingReward?.input.surveyId === pending.input.surveyId
            && current.pendingReward.createdAtMs === pending.createdAtMs && current.pendingReward.distinctId === pending.distinctId) {
            current.pendingReward = null;
          }
        });
      }
    } catch (error) {
      args.logger.warn("product_surveys.reward_retry_failed", {
        errorKind: error instanceof Error ? error.name : "unknown",
      });
    }
  };

  const connectAccount = (bridge: import("../account/accountBridge").AccountBridge) => {
    account = bridge;
    synced = accountSurveys({ owner: () => bridge.status().userId ?? null, enabled: analyticsOn,
      post: (path, body) => {
        if (path === "/account/surveys/offer") {
          const state = read();
          if (!state) return Promise.resolve(null);
          const accountHash = currentAccountHash();
          const shownSurveyIds = Object.keys(state.accountShown);
          if (accountHash && state.accountHash === accountHash && shownSurveyIds.length) {
            return bridge.projectRequest(path, { ...body, history: {
              accountHash, shownSurveyIds, lastShownAtMs: Math.max(...Object.values(state.accountShown)),
            } });
          }
        }
        return bridge.projectRequest(path, body);
      } });
  };
  const getEligibleSurvey = async (): Promise<ProductSurvey | null> => {
    if (analyticsOn()) await retryPendingReward();
    if (offeredThisLaunch || !analyticsOn()) return null;
    if (!launchNoted) noteLaunch();
    if (!launchNoted) return null;
    let state = read();
    if (!state) return null;
    if (account?.status().signedIn && synced) {
      if (state.lastShownAtMs != null && now() - state.lastShownAtMs < SURVEY_GLOBAL_COOLDOWN_MS) return null;
      // Leave the offer available for a later check if we cannot bind its reward.
      const identity = remoteRewardIdentity(currentAccountHash());
      if (args.claimReward && !identity) return null;
      const survey = await synced.getEligible().catch(() => {
        args.logger.warn("product_surveys.offer_failed");
        return null;
      });
      if (!survey || offeredThisLaunch || !analyticsOn()) return null;
      offeredThisLaunch = true;
      remoteOffer = true;
      shownIdentity = identity;
      offered = survey;
      return survey;
    }
    // Nothing local qualifies (first session, cooldown, no signal): no fetch.
    if (eligibleSurveyKeys(history(state), now()).length === 0) return null;
    if (!state.cache || now() - state.cache.fetchedAtMs >= SURVEY_FETCH_INTERVAL_MS || state.cache.fetchedAtMs > now()) {
      await refreshCache();
      if (!analyticsOn()) return null;
      state = read();
      if (!state) return null;
    }
    const survey = pickEligibleSurvey({
      surveys: parseSurveysResponse({ surveys: state.cache?.surveys ?? [] }, now()),
      history: history(state),
      nowMs: now(),
    });
    if (!survey || offeredThisLaunch) return null;
    // Asked last, and only for an install that would otherwise see a survey:
    // at most one request per window that asks, and none inside the cooldown.
    if (!(await isRealUser()) || !analyticsOn() || offeredThisLaunch) return null;
    // A survey whose showing could not be saved would come back next launch.
    if (!update(() => undefined)) return null;
    offeredThisLaunch = true;
    offered = survey;
    return survey;
  };

  const record = async (input: ProductSurveyEventInput): Promise<ProductSurveyEventResult> => {
    if (!input || typeof input !== "object" || typeof input.surveyId !== "string") return { accepted: false };
    const survey = offered;
    if (!survey || survey.id !== input.surveyId || !analyticsOn()) return { accepted: false };
    const owner = remoteOffer ? currentAccountHash() : null;
    const submissionIdentity = remoteOffer && input.kind === "sent" ? remoteRewardIdentity(owner) : null;
    if (remoteOffer) {
      if (!owner || (input.kind === "sent" && args.claimReward && !submissionIdentity)) return { accepted: false };
      const receipt = await synced?.record(input).catch(() => {
        args.logger.warn("product_surveys.event_failed");
        return null;
      });
      if (!receipt?.accepted || !analyticsOn() || owner !== currentAccountHash()) return { accepted: false };
      if (input.kind === "shown") {
        const at = now();
        shownIdentity = remoteRewardIdentity(owner);
        const saved = update((state) => {
          if (state.accountHash !== owner) state.accountShown = {};
          state.accountHash = owner;
          state.accountShown[survey.id] = at;
          state.shown[survey.id] = at;
          state.lastShownAtMs = at;
        });
        remoteShownAt = saved ? at : null;
      }
      if (input.kind !== "sent") return receipt;
    } else if (account?.status().signedIn) return { accepted: false };
    const base = {
      surveyId: survey.id,
      surveyName: survey.name,
      iteration: survey.iteration,
      questions: survey.questions.map((question) => ({ id: question.id, question: question.question })),
    };
    if (input.kind === "shown") {
      // Counted as seen whether or not the event goes out: the person saw it.
      const nowMs = now();
      let firstShow = true;
      const saved = update((state) => {
        firstShow = state.shown[survey.id] == null;
        if (firstShow) state.shown[survey.id] = nowMs;
        state.lastShownAtMs = nowMs;
      });
      if (!saved || !firstShow) return { accepted: false };
      return {
        accepted: args.analytics.captureInternal({
          event: "survey shown",
          surface: "desktop",
          survey: base,
          dedupeKey: `survey-shown:${survey.id}`,
          minimumIntervalMs: SURVEY_GLOBAL_COOLDOWN_MS,
        }).accepted,
      };
    }
    if (sentThisLaunch.has(survey.id)) return { accepted: false };
    if (input.kind === "dismissed") {
      const { accepted } = args.analytics.captureInternal({
        event: "survey dismissed",
        surface: "desktop",
        survey: { ...base, partiallyCompleted: input.partiallyCompleted === true, shownForMs: input.shownForMs },
        dedupeKey: `survey-dismissed:${survey.id}`,
        minimumIntervalMs: SURVEY_GLOBAL_COOLDOWN_MS,
      });
      if (accepted) sentThisLaunch.add(survey.id);
      return { accepted };
    }
    if (input.kind !== "sent") return { accepted: false };
    const responses = validateSurveyAnswers(survey, input.answers);
    if (!responses) return { accepted: false };
    const submissionId = randomUUID();
    const { accepted } = remoteOffer ? { accepted: true } : args.analytics.captureInternal({
      event: "survey sent",
      surface: "desktop",
      survey: { ...base, submissionId, completed: true, responses, shownForMs: input.shownForMs },
      clientEventId: submissionId,
      dedupeKey: `survey-sent:${survey.id}`,
      minimumIntervalMs: SURVEY_GLOBAL_COOLDOWN_MS,
    });
    // A refused answer leaves the survey open so the person can send it again.
    if (!accepted) return { accepted: false };
    sentThisLaunch.add(survey.id);
    if (!args.claimReward) return { accepted: true };
    const openResponses: string[] = [];
    for (const question of survey.questions) {
      const answer = responses[question.id];
      if (answer == null) continue;
      if (question.type === "open" && typeof answer === "string") {
        openResponses.push(answer);
      } else if (question.type === "single_choice" && question.hasOpenChoice && typeof answer === "string" && !question.choices.includes(answer)) {
        openResponses.push(answer);
      } else if (question.type === "multiple_choice" && question.hasOpenChoice && Array.isArray(answer)) {
        for (const item of answer) {
          if (!question.choices.includes(item)) openResponses.push(item);
        }
      }
    }
    const rewardInput: ClaimSurveyRewardInput = {
      surveyId: survey.id,
      surveyKey: survey.key,
      answeredCount: Object.keys(responses).length,
      openResponses,
      shownForMs: input.shownForMs,
    };
    const identity = remoteOffer ? submissionIdentity : args.analytics.getSurveyRewardIdentity();
    const queuePendingReward = (): void => {
      if (!identity?.canQueue(owner)) return;
      update((current) => {
        if (remoteOffer !== (current.accountShown[survey.id] != null)) return;
        if (remoteOffer && (!owner || current.accountHash !== owner || current.accountShown[survey.id] !== remoteShownAt)) return;
        if (!matchesShowingOwner(current, survey.id, identity.distinctId, owner)) return;
        current.pendingReward = { distinctId: identity.distinctId, createdAtMs: now(), input: rewardInput };
      });
    };
    let reward: ProductSurveyRewardOutcome | undefined;
    try {
      const claimed = await args.claimReward(rewardInput);
      if (claimed && claimed.status !== "unavailable") {
        reward = claimed;
      } else {
        queuePendingReward();
        reward = claimed ?? { status: "unavailable", hours: 0 };
      }
    } catch (error) {
      args.logger.warn("product_surveys.reward_failed", {
        errorKind: error instanceof Error ? error.name : "unknown",
      });
      queuePendingReward();
      reward = { status: "unavailable", hours: 0 };
    }
    return { accepted: true, ...(reward ? { reward } : {}) };
  };

  return { connectAccount, noteLaunch, noteActive, getEligibleSurvey, record };
}

export type SurveyService = ReturnType<typeof createSurveyService>;
