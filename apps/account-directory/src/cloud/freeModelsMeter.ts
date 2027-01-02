import type { CloudFreeModelsThrottle } from "./contract";
import type { CloudDb } from "./store";

// ADE Free Models' "no ads, no free tokens" rule. Gravity pays for these
// models through the cards in their chats, so an account that keeps calling
// them with no card asked for is slowed, then paused. Counted per account,
// never per chat: a script can make up a new chat id for every call.
//
// The card event is a card request (`gravity.ts` `handleAd`) in a chat these
// models served, with the turn's text, really made for the person: it went
// to Gravity (whatever Gravity answers, or if Gravity fails: the partner's
// failure is never the person's), or the day's limit alone refused it (the
// account's, or the ceiling on every account's). An ask with no text, one
// the rules refuse (the yes, the switch, a chat these models didn't serve),
// or a second request after an answered no card starts nothing; a turn the
// day's limit refused keeps that answer, so its repeats start nothing again.
// A request that failed keeps the turn as no card, so asking it again starts
// nothing over. A turn starts the meter over once at most, whichever of its
// card requests gets there first (`adPrice.ts` `startMeterOverOnce`): a
// second request after the send's no card, or the reply's end reading the
// answer of a request that went before the chat was one of these, starts it
// over only when nothing of the turn did yet. A current app asks when the
// turn's message is sent, so the meter starts over at the turn's start; an
// older one asks at the reply's end. ADE's apps ask only while the chat's card place is on screen
// in a window in front, so a person using them in the app resets the meter
// with every turn; the meter only fills where nobody asks for cards.
//
// The lines, by what a real reply costs: OpenCode makes one model call per
// step (a tool call and its answer), plus a short title call for each
// message. A usual reply is 5 to 40 calls; a long autonomous one, with
// OpenCode's own in-chat subagents, can reach 100 to 200 before it finishes.
// Each call resends the context, so only uncached tokens advance the meter.
// A stretch without a single card request gets a shorter trial. Once a real
// request arrives, the normal thresholds leave room for long replies.
//
// The same two lines hold in money: what DAEX's own key spent on the account
// with no card asked for (`own_key_micros`, settled by `freeModelsBar.ts`).
// The models only that key runs cost far more a call than Gravity's, so an
// account that asks for no card reaches the dollar lines long before the calls.
// A card request covers the money of the `CARD_COVERS_MS` after it (`card_at`):
// one long reply can cost more than a dollar, and it did ask for its ad.
//
// A second rule, for accounts that do ask but whose network never gets an ad:
// `no_fill_streak` counts the card requests in a row, one a turn and each timed
// one of a long turn, that Gravity answered with no ad. The server's own request
// for an uncovered call (`askFreeModelCoverage`) also advances it when the client
// never asked for a card itself (`card_at == null`). One real Free Models ad
// sets it back to 0, so a person who gets ads, on a VPN or not, never gets near
// the line. At `NO_FILL_PAUSE_STREAK` (10) the models only DAEX's own key runs
// are refused (`free_models_no_ads`), further `no_fill`/limit responses stop
// resetting the meter, background prefetches and server coverage calls stop, and
// Gravity ad requests enter a progressive cooldown (5 min at 11..19, 15 min at
// 20+) with an atomic 1/min probe gate (`free_models_no_fill_probe`). On pure
// VPS/datacenter viewers, unverified Free accounts must connect GitHub or a card
// after `DATACENTER_UNVERIFIED_ZERO_FILL_STREAK` (5). At
// `GRAVITY_NO_FILL_PAUSE_STREAK` (25) even Gravity's models move to a smaller
// daily cap (`GRAVITY_ZERO_FILL_DAILY_CALLS`, or
// `GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS` for unverified Free accounts).
// Gravity failing to answer counts as nothing.

/**
 * A meter with no call going through for this long starts over by itself: a
 * paused chat can age out of the day its cards are counted in (`gravity.ts`
 * `freeModelAdGate`), and a pause must never hold an account for good. A
 * script still gets at most one stretch a day.
 */
export const METER_QUIET_RESET_MS = 24 * 60 * 60_000;

/** Before the first card request of a stretch, limit calls and uncovered spend to a short trial. */
export const NO_CARD_TASTE_CALLS = 15;
export const NO_CARD_PAUSE_CALLS = 40;
const NO_CARD_TASTE_OWN_KEY_MICROS = 100_000;
const NO_CARD_PAUSE_OWN_KEY_MICROS = 200_000;
/** Calls, or uncached input tokens, with no card request before the account is slowed. */
const SLOW_AFTER_CALLS = 200;
const SLOW_AFTER_INPUT_TOKENS = 16_000_000;
/** Calls, or input tokens, with no card request before the account is paused (`free_models_no_cards`). */
const PAUSE_AFTER_CALLS = 400;
const PAUSE_AFTER_INPUT_TOKENS = 32_000_000;
/** DAEX's own money, in micros, spent with no card request before the account is slowed ($0.50), then paused ($1.00). */
const SLOW_AFTER_OWN_KEY_MICROS = 500_000;
const PAUSE_AFTER_OWN_KEY_MICROS = 1_000_000;
/** A call on DAEX's own key that starts within this time of a card request is that request's: a long reply runs on. */
const CARD_COVERS_MS = 45 * 60_000;
/** Card requests in a row with no ad to show that pause the models only DAEX's own key runs (`free_models_no_ads`). */
const NO_FILL_PAUSE_STREAK = 10;
/** Sustained no-fill streak where even Gravity-hosted models move to a tighter daily cap (`GRAVITY_ZERO_FILL_DAILY_CALLS`). */
export const GRAVITY_NO_FILL_PAUSE_STREAK = 25;
/** Daily Gravity-hosted calls allowed while a verified/paid account is in sustained zero-fill (`no_fill_streak >= 25`). */
export const GRAVITY_ZERO_FILL_DAILY_CALLS = 200;
/** Tighter daily Gravity-hosted call cap while an unverified Free account is in sustained zero-fill (`no_fill_streak >= 25`). */
export const GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS = 40;
/** Consecutive zero-fill ad requests on a pure VPS/datacenter viewer before an unverified Free account must connect GitHub or a card. */
export const DATACENTER_UNVERIFIED_ZERO_FILL_STREAK = 5;

/**
 * Progressive cooldown between Gravity ad calls once `no_fill_streak` exceeds `NO_FILL_PAUSE_STREAK` (10).
 * Keeps zero-fill connections from spamming Gravity Ads every few minutes while still probing periodically
 * so a user who turns off a VPN or ad blocker recovers automatically on the next probe.
 */
export function noFillCooldownMs(streak: number): number {
  if (streak <= NO_FILL_PAUSE_STREAK) return 0;
  if (streak < 20) return 5 * 60_000;
  return 15 * 60_000;
}

export type FreeModelMeter = {
  card_at: number | null;
  calls: number;
  input_tokens: number;
  own_key_micros: number;
  no_fill_streak: number;
  slowed_at: number | null;
  paused_at: number | null;
  updated_at: number;
};

export function freeModelMeterStatement(env: CloudDb, userId: string): D1PreparedStatement {
  return env.DB.prepare("select card_at, calls, input_tokens, own_key_micros, no_fill_streak, slowed_at, paused_at, updated_at from cloud_free_model_meters where user_id = ?")
    .bind(userId);
}

export async function readFreeModelMeter(env: CloudDb, userId: string): Promise<FreeModelMeter | null> {
  return freeModelMeterStatement(env, userId).first<FreeModelMeter>();
}

/** Where the meter puts the account now, or null while it runs normally. */
export function throttleOf(meter: Pick<FreeModelMeter, "card_at" | "calls" | "input_tokens" | "own_key_micros" | "updated_at"> | null, now: number): CloudFreeModelsThrottle | null {
  if (!meter || now - meter.updated_at > METER_QUIET_RESET_MS) return null;
  if (meter.card_at == null) {
    if (meter.calls >= NO_CARD_PAUSE_CALLS || meter.own_key_micros >= NO_CARD_PAUSE_OWN_KEY_MICROS) return "paused";
    if (meter.calls >= NO_CARD_TASTE_CALLS || meter.own_key_micros >= NO_CARD_TASTE_OWN_KEY_MICROS) return "slowed";
    return null;
  }
  if (meter.calls >= PAUSE_AFTER_CALLS || meter.input_tokens >= PAUSE_AFTER_INPUT_TOKENS || meter.own_key_micros >= PAUSE_AFTER_OWN_KEY_MICROS) return "paused";
  if (meter.calls >= SLOW_AFTER_CALLS || meter.input_tokens >= SLOW_AFTER_INPUT_TOKENS || meter.own_key_micros >= SLOW_AFTER_OWN_KEY_MICROS) return "slowed";
  return null;
}

/** Whether the account's network gets no ads, so the models only DAEX's own key runs wait for one. A quiet day doesn't end it: only a real ad does. */
export const noAdsHere = (meter: Pick<FreeModelMeter, "no_fill_streak"> | null): boolean => (meter?.no_fill_streak ?? 0) >= NO_FILL_PAUSE_STREAK;

/** Whether the account's connection has sustained zero ad fill, capping Gravity-hosted models too until a real ad arrives. */
export const sustainedZeroFill = (meter: Pick<FreeModelMeter, "no_fill_streak"> | null): boolean => (meter?.no_fill_streak ?? 0) >= GRAVITY_NO_FILL_PAUSE_STREAK;

/**
 * Remaining cooldown in milliseconds before this account may send another Gravity ad request, or 0 if ready.
 * Only queries `cloud_sponsored_turns` once `no_fill_streak` is strictly above `NO_FILL_PAUSE_STREAK` (10).
 */
export async function noFillCooldownRemainingMs(
  env: CloudDb,
  userId: string,
  meter: Pick<FreeModelMeter, "no_fill_streak"> | null,
  now: number,
): Promise<number> {
  const cooldown = noFillCooldownMs(meter?.no_fill_streak ?? 0);
  if (cooldown <= 0) return 0;
  const row = await env.DB.prepare(
    "select max(created_at) as last_at from cloud_sponsored_turns where user_id = ? and ad_json is null and reason in ('no_fill', 'no_fill_send', 'no_fill_send_deferred')",
  ).bind(userId).first<{ last_at: number | null }>();
  if (row?.last_at == null) return 0;
  return Math.max(0, row.last_at + cooldown - now);
}

/** A turn's card request, or a timed one, that Gravity answered with no ad, while `guard` holds. The meter's clock stays: this is no model call. */
export function noFillStatement(env: CloudDb, userId: string, now: number, guard: { sql: string; binds: readonly unknown[] }): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_free_model_meters (user_id, since_at, updated_at, no_fill_streak) select ?, ?, ?, 1 where ${guard.sql}
    on conflict (user_id) do update set no_fill_streak = no_fill_streak + 1
  `).bind(userId, now, now, ...guard.binds);
}

/** A real ad came for the account: the streak is over. Returns true when a no-ads streak (`>= 10`) just recovered. */
export async function noteRealFill(env: CloudDb, userId: string): Promise<boolean> {
  const previous = await env.DB.prepare("select no_fill_streak from cloud_free_model_meters where user_id = ? and no_fill_streak > 0")
    .bind(userId).first<{ no_fill_streak: number }>();
  if (!previous) return false;
  const res = await env.DB.prepare("update cloud_free_model_meters set no_fill_streak = 0 where user_id = ? and no_fill_streak > 0")
    .bind(userId).run();
  return (res.meta?.changes ?? 0) > 0 && previous.no_fill_streak >= NO_FILL_PAUSE_STREAK;
}

/**
 * Records that the user's app asked for a card without resetting accumulated call/token counters.
 * Used while `noAdsHere` defers meter resets so a quiet-day rollover (`card_at = null`) still
 * distinguishes an account asking for ads on a zero-fill connection from one that never asks.
 */
export async function noteCardAsked(env: CloudDb, userId: string, now: number): Promise<void> {
  await env.DB.prepare(`
    insert into cloud_free_model_meters (user_id, calls, input_tokens, since_at, updated_at, card_at)
    values (?, 0, 0, ?, ?, ?)
    on conflict (user_id) do update set card_at = excluded.card_at
  `).bind(userId, now, now, now).run();
}

/**
 * What a call on DAEX's own key cost, once settled, where no card request covers it: none in the 45 minutes before the
 * call started, and none since (which started the meter over). By the call's own time, never the settle's: a stopped
 * answer's cost can come hours later, after a quiet day started the meter over, and then isn't this stretch's
 * (`since_at`). Only while its hold is there, so a second settle adds nothing.
 */
export function meterOwnKeyStatement(env: CloudDb, userId: string, micros: number, holdId: string): D1PreparedStatement {
  return env.DB.prepare(`
    update cloud_free_model_meters set own_key_micros = own_key_micros + ?
    where user_id = ? and exists (select 1 from cloud_free_model_holds h where h.id = ? and since_at <= h.created_at and (card_at is null or card_at < h.created_at - ?))
  `).bind(micros, userId, holdId, CARD_COVERS_MS);
}

/**
 * One model call, whoever answers it; after a quiet day, the first of a new stretch. A call that started before the one
 * counted first moves the stretch's start back, so its own cost is this stretch's too (`meterOwnKeyStatement`); a card
 * request since then still covers it (`card_at`).
 */
export function meterCallStatement(env: CloudDb, userId: string, now: number): D1PreparedStatement {
  const quiet = `cloud_free_model_meters.updated_at < ${now - METER_QUIET_RESET_MS}`;
  return env.DB.prepare(`
    insert into cloud_free_model_meters (user_id, calls, input_tokens, since_at, updated_at) values (?, 1, 0, ?, ?)
    on conflict (user_id) do update set calls = case when ${quiet} then 1 else calls + 1 end,
      input_tokens = case when ${quiet} then 0 else input_tokens end,
      own_key_micros = case when ${quiet} then 0 else own_key_micros end,
      since_at = case when ${quiet} then excluded.since_at else min(since_at, excluded.since_at) end,
      card_at = case when ${quiet} then null else card_at end,
      slowed_at = case when ${quiet} then null else slowed_at end,
      paused_at = case when ${quiet} then null else paused_at end,
      updated_at = excluded.updated_at
  `).bind(userId, now, now);
}

/** A call's uncached input tokens, once its usage is in. */
export function meterTokensStatement(env: CloudDb, userId: string, inputTokens: number, now: number): D1PreparedStatement {
  return env.DB.prepare("update cloud_free_model_meters set input_tokens = input_tokens + ?, updated_at = ? where user_id = ?")
    .bind(inputTokens, now, userId);
}

/**
 * A card request was made in a chat these models served (see above): the
 * meter starts over, only while `guard` holds, read in the same write. A
 * statement for the caller's batch (`adPrice.ts` `startMeterOverOnce`).
 */
export function meterResetStatement(env: CloudDb, userId: string, now: number, guard: { sql: string; binds: readonly unknown[] }): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_free_model_meters (user_id, calls, input_tokens, since_at, updated_at, card_at)
    select ?, 0, 0, ?, ?, ? where ${guard.sql}
    on conflict (user_id) do update set calls = 0, input_tokens = 0, own_key_micros = 0, since_at = excluded.since_at,
      slowed_at = null, paused_at = null, updated_at = excluded.updated_at, card_at = excluded.card_at
  `).bind(userId, now, now, now, ...guard.binds);
}

/**
 * Marks the stretch as slowed or paused the first time a call finds it so.
 * True when this call is the one that marked it (the owner's report counts it once).
 */
export async function markThrottle(env: CloudDb, userId: string, throttle: CloudFreeModelsThrottle, now: number): Promise<boolean> {
  const marked = await (throttle === "paused"
    ? env.DB.prepare("update cloud_free_model_meters set paused_at = ?, slowed_at = coalesce(slowed_at, ?) where user_id = ? and paused_at is null").bind(now, now, userId)
    : env.DB.prepare("update cloud_free_model_meters set slowed_at = ? where user_id = ? and slowed_at is null").bind(now, userId)
  ).run();
  return (marked.meta?.changes ?? 0) > 0;
}
