/**
 * DAEX as a Gravity advertiser: conversions to Gravity's Conversions API
 * (CAPI, https://docs.trygravity.com/advertisers/server-conversions), so
 * Gravity can tell which of its ads (shown in other AI apps) brought DAEX
 * accounts, and optimize campaigns for them.
 *
 * Two kinds of account are reported, and no other:
 * - One that arrived from a Gravity ad: the web app passes the ad click with
 *   the sign-up (`unsafe_metadata.daex_gr`, checked again in
 *   `gravityAttribution.ts`), and the Clerk webhook keeps it here
 *   (`recordGravitySignupAttribution`).
 * - One with no click that the web app marked (`unsafe_metadata.daex_gm`,
 *   `recordGravityOrganicSignup`): signed up in the US or Canada with website
 *   analytics on and no Global Privacy Control, on daex.dev and in the web
 *   app. Gravity matches it (email, IP) to an ad the person saw, and credits
 *   nothing otherwise. Its events carry no click parameters.
 * The site and the web app keep and mark nothing for a browser with website
 * analytics off or Global Privacy Control on.
 *
 * Events (all carry every stored Gravity click parameter, the sign-up's IP,
 * the account email (Gravity hashes it) and a one-way account id):
 * - `CompleteRegistration` when the account is created (Clerk `user.created`).
 * - `Subscribe` when the account first starts a paid plan, with its monthly
 *   price (`billing.ts`).
 * - `FirstAgentRun` (a custom event, `action_source: "app"`) when a computer
 *   signed in to the account first finishes an agent turn a person started
 *   (`POST /cloud/first-agent-run`, `routeFirstAgentRun`), so a campaign can
 *   optimize for people who use DAEX, not just sign up. Only the first counts.
 * Nothing is reported for an account that turned ads off (its
 * `cloud_sponsored_consent` is `declined`: under US state law that is its
 * "sale/sharing" opt-out), for an internal account, or once the click is
 * older than `GRAVITY_ATTRIBUTION_MAX_AGE_MS`.
 *
 * Delivery: each conversion is a row in `ad_conversion_outbox` (key
 * `<event_name>:<event_id>`, so a repeated report is a no-op), sent at once
 * and, on failure, again by the minute cron (`runGravityAdvertiserCron`)
 * within Gravity's 48-hour dedupe window, with the same `event_id` and
 * `event_time`, then given up with one report. The email is read from Clerk
 * at send time and never stored here.
 *
 * Switches (wrangler.jsonc): `GRAVITY_ADVERTISER` `on` sends (anything else
 * keeps the clicks and sends nothing), the secret `GRAVITY_ADVERTISER_API_KEY`
 * (the advertiser account's only key, which can also spend: it never leaves
 * this Worker), and `GRAVITY_ADVERTISER_TEST_CODE`, the code from Events
 * Manager's "Start test", which sends every event as a test (Gravity validates
 * it and stores nothing) until it is removed.
 */
import {
  decodeGravityAttribution,
  GRAVITY_ATTRIBUTION_MAX_AGE_MS,
  sanitizeGravityAttribution,
  type GravityAttribution,
} from "../../../desktop/src/shared/gravityAttribution";
import { sha256Hex } from "../sinkUtils";
import { CLOUD_PATHS } from "./contract";
import { fail } from "./http";
import type { CloudWaitUntil } from "./analytics";
import { lookupClerkUser, type CloudEmailEnv } from "./email";
import { logCloud, reportCloudFailure } from "./store";

export type GravityAdvertiserEnv = Pick<CloudEmailEnv, "CLERK_SECRET_KEY"> & {
  DB: D1Database;
  /** Secret. The Gravity advertiser account's API key. Unset: nothing is sent. */
  GRAVITY_ADVERTISER_API_KEY?: string;
  /** `on` sends conversions; anything else keeps the clicks and sends nothing. */
  GRAVITY_ADVERTISER?: string;
  /** Events Manager's CAPI test code: every event goes as a test (not stored by Gravity) while it is set. */
  GRAVITY_ADVERTISER_TEST_CODE?: string;
  /** The web app's origin: the page a sign-up happens on (`event_source_url`). */
  WEB_CLIENT_ORIGIN?: string;
};

export type GravityConversionName = "CompleteRegistration" | "Subscribe" | "FirstAgentRun";

/** Each conversion's `event_id` prefix, and where it happened: the agent run is in the app, the rest on the web. */
const CONVERSIONS: Record<GravityConversionName, { idPrefix: string; source: "website" | "app" }> = {
  CompleteRegistration: { idPrefix: "signup", source: "website" },
  Subscribe: { idPrefix: "subscribe", source: "website" },
  FirstAgentRun: { idPrefix: "first-agent-run", source: "app" },
};

const GATEWAY_URL = "https://api.trygravity.com/gateway/events";
const SEND_TIMEOUT_MS = 5_000;
/** The wait before each retry; the last ends about 10.5 hours after the first try, well inside the 48-hour dedupe window. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 3_600_000, 6 * 3_600_000] as const;
/** A due row older than this is given up: a retry past Gravity's 48-hour dedupe could count twice. */
const SEND_GIVE_UP_AGE_MS = 40 * 3_600_000;
/** A row being sent holds it this long, so the immediate send and the cron never send one row twice. */
const SEND_LEASE_MS = 5 * 60_000;
const SENDS_PER_TICK = 25;
/** Outbox rows are kept this long, for a support question about a send. */
const OUTBOX_KEEP_MS = 3 * 24 * 3_600_000;
const PRUNE_ROWS_PER_TICK = 500;
/** Statuses that end a row: Gravity has it, or knowingly did not store it. */
const DONE_STATUSES = new Set(["accepted", "ok", "duplicate", "test_ok", "skipped"]);

type AttributionRow = {
  click_json: string;
  organic: number;
  visitor_id: string | null;
  session_id: string | null;
  client_context_json: string | null;
  landing_url: string | null;
  signup_ip: string | null;
  signup_user_agent: string | null;
  captured_at: number;
};

type OutboxRow = {
  event_key: string;
  user_id: string;
  event_json: string;
  created_at: number;
  attempts: number;
  next_attempt_at: number;
};

/** The CAPI event as stored, without `em` (added at send time). */
type StoredEvent = {
  event_name: GravityConversionName;
  event_time: number;
  event_id: string;
  action_source: "website" | "app";
  event_source_url?: string;
  user_data: Record<string, unknown>;
  client_context?: Record<string, unknown>;
  custom_data?: Record<string, unknown>;
};

function apiKey(env: GravityAdvertiserEnv): string | null {
  return env.GRAVITY_ADVERTISER_API_KEY?.trim() || null;
}

/** Whether conversions go out now: switched on, with a key. */
export function gravityAdvertiserSending(env: GravityAdvertiserEnv): boolean {
  return env.GRAVITY_ADVERTISER?.trim() === "on" && apiKey(env) !== null;
}

function testCode(env: GravityAdvertiserEnv): string | null {
  const code = env.GRAVITY_ADVERTISER_TEST_CODE?.trim() ?? "";
  return /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : null;
}

/** A one-way id for the account in Gravity (`external_id`), not the one product analytics uses. */
async function gravityExternalId(userId: string): Promise<string> {
  return (await sha256Hex(`daex-gravity-external-v1:${userId}`)).slice(0, 32);
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * Keeps the sign-up's Gravity ad click (`unsafe_metadata.daex_gr`), when it
 * carries a valid one. The first kept stays (a retried webhook changes
 * nothing). Answers the click, or null.
 */
export async function recordGravitySignupAttribution(
  env: Pick<GravityAdvertiserEnv, "DB">,
  args: { userId: string; encoded: unknown; signupIp: string | null; signupUserAgent: string | null; signedUpAtMs: number },
): Promise<GravityAttribution | null> {
  const attribution = decodeGravityAttribution(args.encoded, args.signedUpAtMs);
  if (!attribution) return null;
  await env.DB.prepare(`
    insert or ignore into ad_attributions
      (user_id, click_json, visitor_id, session_id, client_context_json, landing_url, signup_ip, signup_user_agent, captured_at, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    args.userId,
    JSON.stringify(attribution.click),
    attribution.visitorId ?? null,
    attribution.sessionId ?? null,
    attribution.clientContext ? JSON.stringify(attribution.clientContext) : null,
    attribution.landingUrl ?? null,
    args.signupIp,
    args.signupUserAgent,
    attribution.capturedAt,
    args.signedUpAtMs,
  ).run();
  logCloud("cloud.gravity_advertiser.click_kept", { hasPixelIds: Boolean(attribution.visitorId) });
  return attribution;
}

/**
 * Keeps a sign-up with no ad click that the web app marked for Gravity
 * (`unsafe_metadata.daex_gm`), so its conversions are reported without click
 * parameters. A click kept first stays. Answers whether it is kept.
 */
export async function recordGravityOrganicSignup(
  env: Pick<GravityAdvertiserEnv, "DB">,
  args: { userId: string; signupIp: string | null; signupUserAgent: string | null; signedUpAtMs: number },
): Promise<boolean> {
  const inserted = await env.DB.prepare(`
    insert or ignore into ad_attributions (user_id, click_json, organic, signup_ip, signup_user_agent, captured_at, created_at)
    values (?, '{}', 1, ?, ?, ?, ?)
  `).bind(args.userId, args.signupIp, args.signupUserAgent, args.signedUpAtMs, args.signedUpAtMs).run();
  if (!inserted.meta?.changes) return false;
  logCloud("cloud.gravity_advertiser.organic_kept", {});
  return true;
}

/** Turning ads off is the account's "sale/sharing" opt-out (privacy policy, Ads section): nothing more goes to Gravity. */
async function optedOut(env: Pick<GravityAdvertiserEnv, "DB">, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("select consent from cloud_sponsored_consent where user_id = ?")
    .bind(userId).first<{ consent: string }>();
  return row?.consent === "declined";
}

type FoundAttribution = {
  /** Null for an organic sign-up: no click parameters go to Gravity. */
  attribution: GravityAttribution | null;
  signupIp: string | null;
  signupUserAgent: string | null;
};

async function readAttribution(env: Pick<GravityAdvertiserEnv, "DB">, userId: string, atMs: number): Promise<FoundAttribution | null> {
  const row = await env.DB.prepare(`
    select click_json, organic, visitor_id, session_id, client_context_json, landing_url, signup_ip, signup_user_agent, captured_at
    from ad_attributions where user_id = ?
  `).bind(userId).first<AttributionRow>();
  if (!row) return null;
  if (row.organic === 1) {
    // The same 30 days as a click: past them the row is deleted anyway.
    if (atMs - row.captured_at > GRAVITY_ATTRIBUTION_MAX_AGE_MS) return null;
    return { attribution: null, signupIp: row.signup_ip, signupUserAgent: row.signup_user_agent };
  }
  const attribution = sanitizeGravityAttribution({
    click: parseJson(row.click_json),
    capturedAt: row.captured_at,
    visitorId: row.visitor_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    clientContext: parseJson(row.client_context_json),
    landingUrl: row.landing_url ?? undefined,
  }, atMs);
  return attribution ? { attribution, signupIp: row.signup_ip, signupUserAgent: row.signup_user_agent } : null;
}

function userDataOf(attribution: GravityAttribution | null, signupIp: string | null, signupUserAgent: string | null, externalId: string): Record<string, unknown> {
  return {
    // Every Gravity parameter as it arrived: Gravity attributes with the whole set, never `grclid` alone.
    ...(attribution?.click ?? {}),
    ...(attribution?.visitorId ? { visitor_id: attribution.visitorId } : {}),
    ...(attribution?.sessionId ? { session_id: attribution.sessionId } : {}),
    ...(signupIp ? { client_ip_address: signupIp } : {}),
    ...(signupUserAgent ? { client_user_agent: signupUserAgent } : {}),
    external_id: [externalId],
  };
}

/**
 * Reports one conversion of an account that arrived from a Gravity ad or was
 * marked for Gravity at sign-up; does nothing for any other account. Never throws: a failure is reported, and the
 * caller (a webhook, a billing change) goes on.
 */
export async function reportGravityConversion(
  env: GravityAdvertiserEnv,
  waitUntil: CloudWaitUntil,
  args: {
    userId: string;
    eventName: GravityConversionName;
    /** Stable for this conversion: a retry or a second webhook must give the same one. No personal data. */
    eventKey: string;
    eventTimeMs: number;
    value?: number;
    currency?: string;
    contentName?: string;
  },
  nowMs = Date.now(),
): Promise<void> {
  try {
    const found = await readAttribution(env, args.userId, args.eventTimeMs);
    if (!found) return;
    if (await optedOut(env, args.userId)) return;
    // Only the first paid plan counts (a cancel and a new plan later is not a
    // new customer), and only the first agent run (every computer reports it).
    const firstColumn = args.eventName === "Subscribe" ? "subscribed_at" : args.eventName === "FirstAgentRun" ? "first_agent_run_at" : null;
    if (firstColumn) {
      const first = await env.DB.prepare(`update ad_attributions set ${firstColumn} = ? where user_id = ? and ${firstColumn} is null`)
        .bind(nowMs, args.userId).run();
      if (!first.meta?.changes) return;
    }
    const conversion = CONVERSIONS[args.eventName];
    const externalId = await gravityExternalId(args.userId);
    const eventId = `${conversion.idPrefix}-${(await sha256Hex(`daex-gravity-event-v1:${args.userId}:${args.eventKey}`)).slice(0, 40)}`;
    const webOrigin = env.WEB_CLIENT_ORIGIN?.trim() || "https://app.ade-app.dev";
    const event: StoredEvent = {
      event_name: args.eventName,
      // Seconds, as Gravity's examples send; the same on every retry.
      event_time: Math.floor(args.eventTimeMs / 1000),
      event_id: eventId,
      action_source: conversion.source,
      ...(conversion.source === "website" ? { event_source_url: `${webOrigin.replace(/\/+$/, "")}/` } : {}),
      user_data: userDataOf(found.attribution, found.signupIp, found.signupUserAgent, externalId),
      ...(found.attribution?.clientContext ? { client_context: found.attribution.clientContext } : {}),
      ...(args.value !== undefined || args.contentName
        ? {
          custom_data: {
            ...(args.value !== undefined ? { value: Math.max(0, args.value), currency: args.currency ?? "USD" } : {}),
            ...(args.value !== undefined ? { order_id: eventId } : {}),
            ...(args.contentName ? { content_name: args.contentName } : {}),
          },
        }
        : {}),
    };
    const eventKey = `${args.eventName}:${eventId}`;
    const inserted = await env.DB.prepare(`
      insert or ignore into ad_conversion_outbox (event_key, user_id, event_json, created_at, attempts, next_attempt_at)
      values (?, ?, ?, ?, 0, ?)
    `).bind(eventKey, args.userId, JSON.stringify(event), nowMs, nowMs).run();
    if (!inserted.meta?.changes) return;
    logCloud("cloud.gravity_advertiser.conversion_queued", { event: args.eventName, organic: found.attribution === null });
    if (!gravityAdvertiserSending(env)) return;
    const row: OutboxRow = { event_key: eventKey, user_id: args.userId, event_json: JSON.stringify(event), created_at: nowMs, attempts: 0, next_attempt_at: nowMs };
    const send = sendRow(env, row, nowMs).catch((error: unknown) => {
      reportCloudFailure("cloud.gravity_advertiser.send_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
    if (waitUntil) waitUntil(send);
    else await send;
  } catch (error) {
    reportCloudFailure("cloud.gravity_advertiser.report_failed", { event: args.eventName, message: error instanceof Error ? error.message : "unknown" });
  }
}

async function finish(env: GravityAdvertiserEnv, row: OutboxRow, nowMs: number, status: string, sent: boolean): Promise<void> {
  await env.DB.prepare("update ad_conversion_outbox set next_attempt_at = null, sent_at = ?, attempts = attempts + 1, last_status = ? where event_key = ?")
    .bind(sent ? nowMs : null, status, row.event_key).run();
}

async function retryLater(env: GravityAdvertiserEnv, row: OutboxRow, nowMs: number, status: string, retryAfterMs: number): Promise<void> {
  const delay = RETRY_DELAYS_MS[row.attempts];
  if (delay === undefined || nowMs - row.created_at >= SEND_GIVE_UP_AGE_MS) {
    await finish(env, row, nowMs, `gave_up:${status}`, false);
    reportCloudFailure("cloud.gravity_advertiser.gave_up", { status, attempts: row.attempts + 1 });
    return;
  }
  await env.DB.prepare("update ad_conversion_outbox set next_attempt_at = ?, attempts = attempts + 1, last_status = ? where event_key = ?")
    .bind(nowMs + Math.max(delay, retryAfterMs), status, row.event_key).run();
}

/** `Retry-After` in ms (seconds or an HTTP date), capped at six hours; 0 when absent. */
function retryAfterMs(response: Response, nowMs: number): number {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - nowMs;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 6 * 3_600_000) : 0;
}

/** Sends one outbox row, after claiming it. */
async function sendRow(env: GravityAdvertiserEnv, row: OutboxRow, nowMs: number): Promise<void> {
  const key = apiKey(env);
  if (!key) return;
  const claimed = await env.DB.prepare("update ad_conversion_outbox set next_attempt_at = ? where event_key = ? and next_attempt_at = ?")
    .bind(nowMs + SEND_LEASE_MS, row.event_key, row.next_attempt_at).run();
  if (!claimed.meta?.changes) return;

  if (await optedOut(env, row.user_id)) return finish(env, row, nowMs, "opted_out", false);
  const code = testCode(env);
  const lookup = await lookupClerkUser(env, row.user_id).catch(() => ({ kind: "unavailable" as const }));
  if (lookup.kind === "missing") return finish(env, row, nowMs, "account_gone", false);
  if (lookup.kind === "found" && lookup.user.internal && !code) return finish(env, row, nowMs, "internal", false);
  // Clerk unreachable: try again, since the email is Gravity's strongest match key. The last try goes without it.
  const lastTry = RETRY_DELAYS_MS[row.attempts] === undefined || nowMs - row.created_at >= SEND_GIVE_UP_AGE_MS - SEND_LEASE_MS;
  if (lookup.kind === "unavailable" && !lastTry) return retryLater(env, row, nowMs, "clerk_unavailable", 0);
  const email = lookup.kind === "found" ? lookup.user.email : null;

  const stored = JSON.parse(row.event_json) as StoredEvent;
  const event = { ...stored, user_data: { ...stored.user_data, ...(email ? { em: [email] } : {}) } };
  let response: Response;
  try {
    response = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: { "X-API-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ data: [event], ...(code ? { test_event_code: code } : {}) }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    return retryLater(env, row, nowMs, error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable", 0);
  }
  if (response.status === 422) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    reportCloudFailure("cloud.gravity_advertiser.rejected", { status: 422, event: stored.event_name }, "cloud", { detail });
    return finish(env, row, nowMs, "rejected_422", false);
  }
  // 401 (a key rotated or mistyped) is worth trying again once it is fixed; 429 and 5xx are Gravity's to clear.
  if (!response.ok) {
    if (response.status === 401) reportCloudFailure("cloud.gravity_advertiser.unauthorized", {});
    return retryLater(env, row, nowMs, `http_${response.status}`, retryAfterMs(response, nowMs));
  }
  const body = (await response.json().catch(() => null)) as { results?: Array<{ status?: unknown; error?: unknown }> } | null;
  const result = body?.results?.[0];
  const status = typeof result?.status === "string" ? result.status : "unknown";
  if (DONE_STATUSES.has(status)) {
    logCloud("cloud.gravity_advertiser.sent", { event: stored.event_name, status, test: Boolean(code) });
    return finish(env, row, nowMs, status, true);
  }
  // `error`: Gravity read the event and could not use it; sending it again won't change that.
  reportCloudFailure("cloud.gravity_advertiser.event_error", { event: stored.event_name, status }, "cloud", {
    error: typeof result?.error === "string" ? result.error.slice(0, 300) : null,
  });
  return finish(env, row, nowMs, `error:${status}`.slice(0, 64), false);
}

/**
 * The minute cron's share: sends due rows (one indexed read when none is
 * due, nothing while sending is off), and at minute 29 of each hour deletes
 * clicks past their 30 days and outbox rows past theirs.
 */
export async function runGravityAdvertiserCron(env: GravityAdvertiserEnv, scheduledTime: number, nowMs = Date.now()): Promise<void> {
  if (gravityAdvertiserSending(env)) {
    const due = (await env.DB.prepare(`
      select event_key, user_id, event_json, created_at, attempts, next_attempt_at from ad_conversion_outbox
      where next_attempt_at is not null and next_attempt_at <= ? order by next_attempt_at limit ?
    `).bind(nowMs, SENDS_PER_TICK).all<OutboxRow>()).results ?? [];
    for (const row of due) {
      if (nowMs - row.created_at >= SEND_GIVE_UP_AGE_MS) {
        await finish(env, row, nowMs, "gave_up:too_old", false);
        continue;
      }
      await sendRow(env, row, nowMs);
    }
  }
  if (new Date(scheduledTime).getUTCMinutes() !== 29) return;
  await env.DB.prepare(`delete from ad_attributions where user_id in (select user_id from ad_attributions where captured_at < ? limit ${PRUNE_ROWS_PER_TICK})`)
    .bind(nowMs - GRAVITY_ATTRIBUTION_MAX_AGE_MS).run();
  await env.DB.prepare(`delete from ad_conversion_outbox where event_key in (select event_key from ad_conversion_outbox where created_at < ? limit ${PRUNE_ROWS_PER_TICK})`)
    .bind(nowMs - OUTBOX_KEEP_MS).run();
}

/**
 * `POST /cloud/first-agent-run`: a computer signed in to this account
 * finished its first agent turn a person started (the desktop app and the
 * brain, `firstAgentRunReport.ts`). Always 204 with no body, so the answer
 * never says whether a Gravity ad brought the account. Null for any other
 * path.
 */
export async function routeFirstAgentRun(
  request: Request,
  path: string,
  env: GravityAdvertiserEnv,
  userId: string,
  waitUntil: CloudWaitUntil,
  nowMs = Date.now(),
): Promise<Response | null> {
  if (path !== CLOUD_PATHS.firstAgentRun) return null;
  if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
  await reportGravityConversion(env, waitUntil, { userId, eventName: "FirstAgentRun", eventKey: "first-agent-run", eventTimeMs: nowMs }, nowMs);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** Account deletion: the click and every queued or sent conversion of the account. */
export async function deleteGravityAdvertiserAccount(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from ad_attributions where user_id = ?").bind(userId),
    db.prepare("delete from ad_conversion_outbox where user_id = ?").bind(userId),
  ]);
}
