import { workerKeyedHash } from "../cloud/freePlan";
import { fail, json } from "../cloud/http";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { accountDistinctId } from "../sinkUtils";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { catalog, deliver, eventProperties, submissionUuid, surveyTarget } from "./analytics";
import { DAY, SURVEY_ID, type Receipt, type SurveyEvent, type SurveyOffer, type SurveyOfferRequest } from "./contract";

type Surface = "web" | "desktop";
const cooldown = 21 * DAY;
const claimMs = 10_000; // Longer than the delivery timeout, including across offer expiry.
const conflict = () => fail("survey_conflict", "This survey is no longer available.", 409);
const schemaHash = (schema: object) => sha256Hex(JSON.stringify(schema));

export async function eraseSurveys(db: D1Database, userId: string) {
  await db.batch(["history", "days", "seen", "events", "offers"].map((table) =>
    db.prepare("delete from account_survey_" + table + " where user_id = ?").bind(userId)));
}

export async function reserveOffer(env: CloudEnv, userId: string, surface: Surface, input: SurveyOfferRequest, now: number): Promise<SurveyOffer | null> {
  const db = env.DB;
  const day = Math.floor(now / DAY);
  const prior = input.history;
  const reconcile = prior && prior.accountHash === await accountDistinctId(userId) && Array.isArray(prior.shownSurveyIds)
    && Number.isSafeInteger(prior.lastShownAtMs) && prior.lastShownAtMs > 0;
  const shownAt = reconcile ? Math.min(now, prior.lastShownAtMs) : 0;
  const ids = reconcile ? prior.shownSurveyIds.filter((s) => typeof s === "string" && SURVEY_ID.test(s)).slice(0, 100) : [];
  const [, , , , , , history, days, seen] = await db.batch<Record<string, unknown>>([
    db.prepare(`insert into account_survey_history (user_id,first_seen_at,last_active_at,launches,last_launch,last_shown_at)
      select ?,?,?,1,?,? where not exists(select 1 from account_erasures where user_id = ?)
      on conflict(user_id) do update set
        previous_active_at = case when last_launch <> excluded.last_launch then last_active_at else previous_active_at end,
        launches = launches + (last_launch <> excluded.last_launch), last_launch = excluded.last_launch,
        last_active_at = max(last_active_at,excluded.last_active_at), last_shown_at = max(coalesce(last_shown_at,0),excluded.last_shown_at)`)
      .bind(userId, now, now, input.launchId, shownAt, userId),
    db.prepare("insert or ignore into account_survey_days select ?,? where changes() = 1").bind(userId, day),
    db.prepare("delete from account_survey_days where user_id = ? and day < ?").bind(userId, day - 59),
    db.prepare(`insert or ignore into account_survey_seen select ?,value,? from json_each(?)
      where not exists (select 1 from account_erasures where user_id = ?)`).bind(userId, shownAt, JSON.stringify(ids), userId),
    db.prepare(`delete from account_survey_offers where user_id = ? and state = 'reserved' and
      (expires_at <= ? or exists(select 1 from account_survey_seen where user_id = ? and survey_id = account_survey_offers.survey_id))
      and not exists(select 1 from account_survey_events where offer_id = account_survey_offers.offer_id
        and accepted_at is null and claimed_at >= ?)`)
      .bind(userId, now, userId, now - claimMs),
    db.prepare(`delete from account_survey_events where user_id = ? and accepted_at is null
      and not exists(select 1 from account_survey_offers where offer_id = account_survey_events.offer_id)`).bind(userId),
    db.prepare("select * from account_survey_history where user_id = ?").bind(userId),
    db.prepare("select count(*) as days, sum(day >= ?) as recent from account_survey_days where user_id = ?").bind(day - 27, userId),
    db.prepare("select survey_id from account_survey_seen where user_id = ?").bind(userId),
  ]);
  const h = history.results[0] as Record<string, number>;
  if (!h || h.launches <= 1 || h.last_shown_at > now - cooldown) return null;
  const age = Math.floor((now - h.first_seen_at) / DAY);
  const keys: string[] = [];
  if (h.previous_active_at && now - h.previous_active_at >= 10 * DAY) keys.push("returning");
  if (age >= 3 && age <= 10 && Number(days.results[0].days) <= 2) keys.push("early");
  if (Number(days.results[0].recent) >= 7) keys.push("pmf");
  if (!keys.length) return null;
  const target = await surveyTarget(env, userId);
  if (!target) return null;
  const surveys = await catalog(target, now);
  for (const key of keys) {
    const survey = surveys.find((s) => s.key === key && !seen.results.some((r) => r.survey_id === s.id)
      && (surface !== "web" || ["rating", "single_choice"].includes(s.questions[0].type)));
    if (!survey) continue;
    const offerId = crypto.randomUUID(), expiresAt = now + 120_000;
    const result = await db.prepare(`insert or ignore into account_survey_offers
      select ?,user_id,?,?,?,?,'reserved' from account_survey_history where user_id = ? and last_shown_at <= ?
      and not exists(select 1 from account_survey_seen where user_id = ? and survey_id = ?)
      and not exists(select 1 from account_erasures where user_id = ?)`)
      .bind(offerId, survey.id, surface, await schemaHash(survey), expiresAt, userId, now - cooldown, userId, survey.id, userId).run();
    return result.meta.changes ? { offerId, expiresAt, survey } : null;
  }
  return null;
}

export async function acceptEvent(env: CloudEnv, userId: string, surface: Surface, input: SurveyEvent, now: number) {
  const db = env.DB;
  const { eventId, offerId, surveyId, kind } = input;
  // A keyed fingerprint detects conflicting retries without saving the response.
  const fingerprint = await workerKeyedHash(env, "survey-receipt-v1", JSON.stringify([surface, offerId, surveyId, kind,
    kind === "sent" ? Object.entries(input.answers).sort(([a], [b]) => a.localeCompare(b)) : null,
    kind === "dismissed" && input.partiallyCompleted, kind !== "shown" && input.shownForMs]));
  const receipt = (acceptedAt: number) => json({ accepted: true, eventId, acceptedAt } satisfies Receipt);
  // Earlier Workers marked a failed send with a zero timestamp but left
  // the unique pending-offer slot occupied. Recover those offers on retry.
  if (kind !== "shown") {
    await db.prepare("delete from account_survey_events where user_id = ? and offer_id = ? and kind <> 'shown' and accepted_at is null and claimed_at = 0")
      .bind(userId, offerId).run();
  }
  const prior = await db.prepare("select fingerprint,accepted_at from account_survey_events where user_id = ? and event_id = ?")
    .bind(userId, eventId).first<{ fingerprint: string; accepted_at: number | null }>();
  if (prior && prior.fingerprint !== fingerprint) return conflict();
  if (prior?.accepted_at != null) return receipt(prior.accepted_at);
  const offer = await db.prepare("select schema_hash,state,expires_at from account_survey_offers where user_id = ? and offer_id = ? and survey_id = ? and surface = ?")
    .bind(userId, offerId, surveyId, surface).first<{ schema_hash: string; state: string; expires_at: number }>();
  if (!offer || (!prior && (kind === "shown" ? offer.state !== "reserved" || offer.expires_at <= now : offer.state !== "shown"))) return conflict();
  const target = await surveyTarget(env, userId);
  if (!target) return fail("survey_disabled", "Feedback is unavailable.", 403);
  const survey = (await catalog(target, now)).find((s) => s.id === surveyId);
  if (!survey || await schemaHash(survey) !== offer.schema_hash) return conflict();
  const uuid = await submissionUuid(userId, eventId);
  const properties = eventProperties(input, survey, uuid);
  if (!properties) return fail("bad_request", "Check the survey answers.", 400);

  // The reserved offer excludes other surfaces while delivery is in flight.
  // Only a successful receipt spends the display budget.
  const at = Date.now();
  const claim = await db.prepare(`insert or ignore into account_survey_events
      select ?,?,?,?, ?,?,null from account_survey_offers o where user_id = ? and offer_id = ?
        and not exists(select 1 from account_erasures where user_id = ?)
        and ((? = 'shown' and state = 'reserved' and expires_at > ?
          and (select last_shown_at from account_survey_history where user_id = o.user_id) <= ?
          and not exists(select 1 from account_survey_seen where user_id = o.user_id and survey_id = o.survey_id))
          or (? <> 'shown' and state = 'shown' and exists(select 1 from account_survey_events where offer_id = o.offer_id and kind = 'shown' and accepted_at is not null)))
      on conflict(user_id,event_id) do update set claimed_at = excluded.claimed_at
        where accepted_at is null and fingerprint = excluded.fingerprint and claimed_at < ?`)
    .bind(userId, eventId, offerId, kind, fingerprint, at, userId, offerId, userId, kind, at, at - cooldown, kind, at - claimMs).run();
  if (!claim.meta.changes) {
    // Only legacy Workers could leave an unaccepted event on a shown offer.
    if (!prior || kind !== "shown" || offer.state !== "shown") return conflict();
    const retry = await db.prepare(`update account_survey_events set claimed_at = ? where user_id = ? and event_id = ?
      and accepted_at is null and fingerprint = ? and claimed_at < ?`).bind(at, userId, eventId, fingerprint, at - claimMs).run();
    if (!retry.meta.changes) return conflict();
  }
  try {
    await deliver(target, input, surface, properties, uuid);
  } catch {
    reportCloudFailure("surveys.delivery_failed", { surface: "worker", component: "account-surveys", code: kind }, "surveys");
    // Preserve the shown UUID, but allow edits or dismissal after a failed send.
    const release = kind === "shown" ? "update account_survey_events set claimed_at = 0" : "delete from account_survey_events";
    await db.prepare(release + " where user_id = ? and event_id = ? and claimed_at = ? and accepted_at is null")
      .bind(userId, eventId, at).run();
    return fail("survey_delivery_failed", "Try sending your feedback again.", 503);
  }
  const acceptedAt = Date.now();
  const [finished] = await db.batch([
    db.prepare("update account_survey_events set accepted_at = ? where user_id = ? and event_id = ? and claimed_at = ? and accepted_at is null")
      .bind(acceptedAt, userId, eventId, at),
    db.prepare("update account_survey_offers set state = ? where offer_id = ? and state = ? and changes() = 1")
      .bind(kind, offerId, kind === "shown" ? "reserved" : "shown"),
    ...(kind === "shown" ? [
      db.prepare(`insert into account_survey_seen select ?,?,? where changes() = 1
        on conflict(user_id,survey_id) do update set shown_at = max(shown_at,excluded.shown_at)`).bind(userId, surveyId, acceptedAt),
      db.prepare("update account_survey_history set last_shown_at = max(coalesce(last_shown_at,0),?) where user_id = ? and changes() = 1")
        .bind(acceptedAt, userId),
    ] : []),
  ]);
  return finished.meta.changes ? receipt(acceptedAt) : conflict();
}
