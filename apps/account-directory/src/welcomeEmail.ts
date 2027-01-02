/**
 * The day-2 getting-started email: one email per new account, a day after
 * sign-up, through Resend.
 *
 * Most new accounts sign in and never start a chat, and those who do start
 * one mostly come back. So the email has one job: get the person to a first
 * agent chat. It comes in two forms, picked when it is sent:
 *
 * - `start`: the account has no computer yet, of its own or in ADE Cloud.
 *   The button opens DAEX on the web, which needs no install; a link under it
 *   offers the desktop app.
 * - `first_chat`: a computer is signed in (its own, or an ADE Cloud one).
 *   The email is only about starting a chat.
 *
 * The flow:
 *
 * 1. Clerk's `user.created` webhook (`signupAnalytics.ts`) calls
 *    `scheduleWelcomeEmail`: one `welcome_emails` row, due a day after the
 *    account's Clerk `created_at`. An internal account gets none, and a
 *    retried delivery keeps the first row.
 * 2. The minute cron calls `runWelcomeEmails`. Every tenth minute it reads up
 *    to 20 due rows (one indexed read when none is due), claims each one, and
 *    sends it, or ends it as skipped: an account that unsubscribed, was
 *    deleted or flagged internal since, has no address, already ran an agent
 *    (`accountWorkSql`: work the server sees, or a computer saying an agent
 *    ran on it), or whose row came due more than two days ago (a late
 *    webhook, or a Worker that had no Resend key). It can wait, so it gives
 *    way to the emails that can't: once the day's emails reach the soft cap,
 *    or Resend's quota is used up, the rest wait for midnight UTC
 *    (`cloud/resendBudget.ts`), and the wait costs no try.
 * 3. A sent email is also one `ade_welcome_email_sent` PostHog event on the
 *    account's distinct id, so a dashboard can compare who came back. Links in
 *    the email carry `utm_campaign=welcome_day2`.
 *
 * Every email has an unsubscribe link and the one-click `List-Unsubscribe`
 * headers (RFC 8058). The link is signed with a key derived from
 * `CLOUD_CHAT_MASTER_KEY`; `GET` shows a confirm button and only `POST`
 * records the opt-out, so a mail scanner that follows links unsubscribes no
 * one. Resend's `Idempotency-Key` is the row's, so a send retried after a lost
 * answer is still one email.
 *
 * Log lines name the outcome and the form, never the address, the name or
 * the account id. `WELCOME_EMAILS=0` (a Worker var) stops every send.
 */

import { constantTimeEqual } from "../../worker-common/src/crypto";
import { sendAnalyticsEvent } from "./cloud/analytics";
import { workerKeyedHash } from "./cloud/freePlan";
import {
  FROM_ADDRESS,
  isExampleAddress,
  lookupClerkUser,
  postToResend,
  type ClerkUserLookup,
  type ResendAnswer,
  type ResendRefusal,
} from "./cloud/email";
import { lowPriorityHold, type LowPriorityHold } from "./cloud/resendBudget";
import { readEmailSuppression } from "./resendWebhook";
import { logCloud, reportCloudFailure, warnCloud } from "./cloud/store";
import { BAND_IMAGE_URL, COLORS, escapeHtml, FONT, LOGO_URL, renderEmailPage, SITE_URL, type EmailAction } from "./emailFrame";
import { accountDistinctId, uuidFromSeed } from "./sinkUtils";
import { trustedHttpsOrigin } from "./trustedOrigin";
import { accountWorkSql } from "./lifecycleEmail/campaigns";
import {
  CATEGORY_LABELS,
  EMAIL_CAP_LONG_MAX,
  EMAIL_CAP_LONG_MS,
  EMAIL_CAP_SHORT_MS,
  lifecycleCategoryOf,
  type LifecycleCategory,
} from "./lifecycleEmail/categories";

export type WelcomeEmailEnv = {
  DB?: D1Database;
  RESEND_API_KEY?: string;
  CLERK_SECRET_KEY?: string;
  /** Keys the unsubscribe link (HKDF label below). */
  CLOUD_CHAT_MASTER_KEY?: string;
  /** This Worker's public https origin: the unsubscribe link's host. Unset, no email is sent. */
  BILLING_RETURN_ORIGIN?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
  /** `0` stops every send; rows wait, then end as stale. */
  WELCOME_EMAILS?: string;
  RESEND_MONTHLY_QUOTA?: string;
  CLOUD_ALERT_EMAIL?: string;
};

const DAY_MS = 24 * 60 * 60_000;
/** Sign-up to send. */
const WELCOME_EMAIL_DELAY_MS = DAY_MS;
/** A row this far past due is not sent: the email says "yesterday". */
const STALE_AFTER_MS = 2 * DAY_MS;
/** A claim older than this is a tick that died; the row can be claimed again. */
const CLAIM_TIMEOUT_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const BATCH_LIMIT = 20;
/** The minute of every ten the cron works on. */
const RUN_MINUTE = 4;
const UNSUBSCRIBE_KEY_LABEL = "ade-email-unsubscribe-v1";
export const UNSUBSCRIBE_PATH = "/email/unsubscribe";
const UTM = "utm_source=email&utm_medium=lifecycle&utm_campaign=welcome_day2";
const DOWNLOAD_URL = `${SITE_URL}/?${UTM}`;
const WEB_APP_URL = `https://app.ade-app.dev/?${UTM}`;

type WelcomeVariant = "start" | "first_chat";
type Outcome =
  | "sent"
  | "failed"
  | "skipped_stale"
  | "skipped_opted_out"
  | "skipped_cap"
  | "skipped_active"
  | "skipped_no_account"
  | "skipped_internal"
  | "skipped_no_address"
  | "skipped_suppressed";

/** From Clerk's `user.created`: the account's one row, due a day later. Internal accounts get none. */
export async function scheduleWelcomeEmail(
  db: D1Database,
  account: { userId: string; signedUpAtMs: number; internal: boolean },
): Promise<void> {
  if (account.internal) return;
  await db.prepare(
    "insert into welcome_emails (user_id, signed_up_at, due_at) values (?, ?, ?) on conflict(user_id) do nothing",
  ).bind(account.userId, account.signedUpAtMs, account.signedUpAtMs + WELCOME_EMAIL_DELAY_MS).run();
}

/** `user.deleted`: the account's rows and opt-outs go with it, the lifecycle emails' too (`lifecycleEmail/`). */
export async function deleteWelcomeEmailRows(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from welcome_emails where user_id = ?").bind(userId),
    db.prepare("delete from email_opt_outs where user_id = ?").bind(userId),
    db.prepare("delete from lifecycle_email_log where user_id = ?").bind(userId),
    db.prepare("delete from email_category_opt_outs where user_id = ?").bind(userId),
  ]);
}

export function publicOrigin(env: WelcomeEmailEnv): string | null {
  return trustedHttpsOrigin(env.BILLING_RETURN_ORIGIN, { requireExactOrigin: true });
}

function unsubscribeToken(env: WelcomeEmailEnv, userId: string): Promise<string> {
  return workerKeyedHash(env, UNSUBSCRIBE_KEY_LABEL, userId);
}

/**
 * The signed unsubscribe link. A lifecycle email names its `category`, so the
 * page can offer "stop these" beside "stop all"; the token covers the account
 * only (a changed category still opts out only that account).
 */
export async function unsubscribeUrl(env: WelcomeEmailEnv, origin: string, userId: string, category?: LifecycleCategory): Promise<string> {
  const query = new URLSearchParams({ u: userId, t: await unsubscribeToken(env, userId) });
  if (category) query.set("c", category);
  return `${origin}${UNSUBSCRIBE_PATH}?${query.toString()}`;
}

/** What a send needs from the Worker's settings, read once a tick. */
type Sender = { resendKey: string; origin: string };

/**
 * The sender, or why no email can go out right now. Without the signing key
 * the unsubscribe link would be keyed with the public development constant,
 * so anyone could forge one: no email goes out until it is set.
 */
function readSender(env: WelcomeEmailEnv): { kind: "ready"; sender: Sender } | { kind: "blocked"; reason: string } {
  if (env.WELCOME_EMAILS?.trim() === "0") return { kind: "blocked", reason: "turned_off" };
  const resendKey = env.RESEND_API_KEY?.trim();
  if (!resendKey) return { kind: "blocked", reason: "no_resend_key" };
  if (!env.CLERK_SECRET_KEY?.trim()) return { kind: "blocked", reason: "no_clerk_key" };
  if (!env.CLOUD_CHAT_MASTER_KEY?.trim()) return { kind: "blocked", reason: "no_signing_key" };
  const origin = publicOrigin(env);
  if (!origin) return { kind: "blocked", reason: "no_public_origin" };
  return { kind: "ready", sender: { resendKey, origin } };
}

type DueRow = { user_id: string; signed_up_at: number; due_at: number; attempts: number };

/**
 * The cron's step. `scheduledMs` (the tick's minute) picks which ticks run;
 * every claim and stamp uses the real clock, so a long tick's late claim is
 * not taken for a dead one by the next tick.
 */
export async function runWelcomeEmails(env: WelcomeEmailEnv, scheduledMs: number): Promise<void> {
  if (!env.DB) return;
  if (new Date(scheduledMs).getUTCMinutes() % 10 !== RUN_MINUTE) return;
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    select user_id, signed_up_at, due_at, attempts from welcome_emails
    where finished_at is null and due_at <= ? and (claimed_at is null or claimed_at < ?)
    order by due_at limit ${BATCH_LIMIT}
  `).bind(now, now - CLAIM_TIMEOUT_MS).all<DueRow>();
  if (!results.length) return;
  const settings = readSender(env);
  let hold: LowPriorityHold | null = null;
  for (const row of results) {
    // Waiting rows still end as stale once they are too old to say "yesterday".
    if (Date.now() - row.due_at > STALE_AFTER_MS) {
      await finish(env.DB, row.user_id, "skipped_stale");
      continue;
    }
    if (settings.kind !== "ready" || hold) continue;
    // Asked before each claim: the last email may have been the one that reached the cap.
    hold = await lowPriorityHold(env.DB, Date.now(), env);
    if (!hold) await sendOne(env, env.DB, row, settings.sender);
  }
  if (settings.kind === "blocked") warnCloud("welcome_email.waiting", { reason: settings.reason, due: results.length });
  else if (hold) warnCloud("welcome_email.waiting", { ...hold, due: results.length });
}

async function finish(db: D1Database, userId: string, outcome: Outcome, variant?: WelcomeVariant): Promise<void> {
  await db.prepare("update welcome_emails set finished_at = ?, outcome = ? where user_id = ? and finished_at is null")
    .bind(Date.now(), outcome, userId).run();
  logCloud(`welcome_email.${outcome}`, variant ? { variant } : {});
}

/** Resend answers that a later try can change: a rate limit, a server error, a key or domain problem. */
export const retryableResendStatus = (status: number): boolean => status === 401 || status === 403 || status === 429 || status >= 500;

async function sendOne(env: WelcomeEmailEnv, db: D1Database, row: DueRow, sender: Sender): Promise<void> {
  // The claim: one tick sends a row, even when two ticks overlap.
  const claimedAt = Date.now();
  const claim = await db.prepare(`
    update welcome_emails set claimed_at = ?, attempts = attempts + 1
    where user_id = ? and finished_at is null and (claimed_at is null or claimed_at < ?)
  `).bind(claimedAt, row.user_id, claimedAt - CLAIM_TIMEOUT_MS).run();
  if ((claim.meta?.changes ?? 0) !== 1) return;
  const attempt = row.attempts + 1;
  /** Try again next run, or end as failed after the last try. The owner hears of either. */
  const retryLater = async (code: string, refusal?: ResendRefusal) => {
    if (attempt >= MAX_ATTEMPTS) {
      reportCloudFailure("welcome_email.failed", { code }, "welcome_email", refusal);
      return finish(db, row.user_id, "failed");
    }
    reportCloudFailure("welcome_email.retrying", { code }, "welcome_email", refusal);
    await db.prepare("update welcome_emails set claimed_at = null where user_id = ? and finished_at is null").bind(row.user_id).run();
  };

  // Stopping all tips, or only getting-started emails (its lifecycle category), stops this one.
  const optedOut = await db.prepare(`
    select 1 as found from email_opt_outs where user_id = ?1
    union all select 1 from email_category_opt_outs where user_id = ?1 and category = 'onboarding'
    limit 1
  `).bind(row.user_id).first<{ found: number }>();
  if (optedOut) return finish(db, row.user_id, "skipped_opted_out");
  // The lifecycle emails' cap holds for this one too. Read after the claim,
  // which a lifecycle claim counts, so the two never both go.
  const recent = await db.prepare(`
    select
      (select count(*) from lifecycle_email_log where user_id = ?1 and outcome in ('sending', 'sent') and claimed_at > ?2) as short,
      (select count(*) from lifecycle_email_log where user_id = ?1 and outcome in ('sending', 'sent') and claimed_at > ?3) as long
  `).bind(row.user_id, claimedAt - EMAIL_CAP_SHORT_MS, claimedAt - EMAIL_CAP_LONG_MS).first<{ short: number; long: number }>();
  if (Number(recent?.short ?? 0) > 0 || Number(recent?.long ?? 0) >= EMAIL_CAP_LONG_MAX) {
    return finish(db, row.user_id, "skipped_cap");
  }
  // Someone who already ran an agent needs no getting-started email, and the
  // `first_chat` form would tell them to start a chat. Their computers say so
  // on the heartbeat (`machines.chat_started`); the server sees the rest.
  const active = await db.prepare(`select 1 as found from welcome_emails w where w.user_id = ? and ${accountWorkSql("w")}`)
    .bind(row.user_id).first<{ found: number }>();
  if (active) return finish(db, row.user_id, "skipped_active");

  let lookup: ClerkUserLookup;
  try {
    lookup = await lookupClerkUser(env, row.user_id);
  } catch {
    return retryLater("clerk_unreachable");
  }
  // Only Clerk's 404 means the account is gone; any other refusal is Clerk's problem.
  if (lookup.kind === "missing") return finish(db, row.user_id, "skipped_no_account");
  if (lookup.kind !== "found") return retryLater(`clerk_${lookup.kind}`);
  const { user } = lookup;
  if (user.internal) return finish(db, row.user_id, "skipped_internal");
  // An example.com address is a test account's: Resend refuses it.
  if (!user.email || isExampleAddress(user.email)) return finish(db, row.user_id, "skipped_no_address");
  // A permanently bounced or complained address must never receive marketing/welcome mail again.
  if (await readEmailSuppression(env, user.email)) return finish(db, row.user_id, "skipped_suppressed");

  // Any computer counts: one of the person's own, or an ADE Cloud one.
  const machine = await db.prepare(`
    select 1 as found from machines where user_id = ?
    union all select 1 from cloud_computers where user_id = ? and deleted_at is null
    limit 1
  `).bind(row.user_id, row.user_id).first<{ found: number }>();
  const variant: WelcomeVariant = machine ? "first_chat" : "start";
  const unsubscribe = await unsubscribeUrl(env, sender.origin, row.user_id);
  const email = renderWelcomeEmail({ variant, firstName: user.firstName, signedUpAtMs: row.signed_up_at, unsubscribeUrl: unsubscribe });

  let answer: ResendAnswer;
  try {
    answer = await postToResend(env, sender.resendKey, "welcome", {
      from: FROM_ADDRESS,
      to: [user.email],
      subject: email.subject,
      text: email.text,
      html: email.html,
      headers: {
        "List-Unsubscribe": `<${unsubscribe}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      tags: [{ name: "kind", value: "welcome_day2" }, { name: "variant", value: variant }],
    }, `welcome-day2/${await uuidFromSeed(`ade-welcome-email-v1:${row.user_id}`)}`);
  } catch {
    return retryLater("resend_unreachable");
  }
  // 409: an earlier try under the same idempotency key already reached
  // Resend (its answer was lost), so that email is the one that went.
  if (!answer.ok && answer.status !== 409) {
    const { status, refusal } = answer;
    warnCloud("welcome_email.refused", { variant, status, attempt, ...refusal });
    if (answer.quotaSpent) {
      // Not this email's fault: the row is as it was before the claim, and goes out once the quota is back.
      await db.prepare("update welcome_emails set claimed_at = null, attempts = attempts - 1 where user_id = ? and claimed_at = ? and finished_at is null")
        .bind(row.user_id, claimedAt).run();
      return;
    }
    if (retryableResendStatus(status)) return retryLater(`resend_${status}`, refusal);
    reportCloudFailure("welcome_email.failed", { code: `resend_${status}` }, "welcome_email", refusal);
    return finish(db, row.user_id, "failed", variant);
  }
  await finish(db, row.user_id, "sent", variant);
  await captureSent(env, row.user_id, variant);
}

/** `ade_welcome_email_sent` on the account's distinct id. Best effort: the email already went. */
async function captureSent(env: WelcomeEmailEnv, userId: string, variant: WelcomeVariant): Promise<void> {
  try {
    await sendAnalyticsEvent(env, {
      event: "ade_welcome_email_sent",
      distinct_id: await accountDistinctId(userId),
      uuid: await uuidFromSeed(`ade-welcome-email-sent-v1:${userId}`),
      timestamp: new Date().toISOString(),
      properties: { variant, client: "account", interactive: false, $geoip_disable: true },
    });
  } catch {
    warnCloud("welcome_email.capture_failed", { variant });
  }
}

// ---------------------------------------------------------------------------
// The email

type RenderedWelcomeEmail = { subject: string; text: string; html: string };

function signupDay(signedUpAtMs: number): string {
  return new Date(signedUpAtMs).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).replace(" ", "\u00A0");
}

/** The email for one account. Pure: everything it shows comes in. Kept short on purpose. */
function renderWelcomeEmail(input: {
  variant: WelcomeVariant;
  /** Clerk's first name, already cut to one word. */
  firstName: string | null;
  signedUpAtMs: number;
  unsubscribeUrl: string;
}): RenderedWelcomeEmail {
  const name = input.firstName?.trim() || null;
  const start = input.variant === "start";
  const subject = start ? "Run your first agent in DAEX" : "One step left in DAEX";
  const heading: [string, string] = start
    ? [name ? `${name}, run your` : "Run your", "first agent"]
    : [name ? `${name}, one step left` : "One step left", "Start a chat"];
  const line = start ? "Start free in your browser. Nothing to install." : "Open a repo, pick an agent and ask it something.";
  const action: EmailAction = { label: start ? "Start in your browser" : "Open DAEX", url: WEB_APP_URL };
  const secondary: EmailAction | undefined = start ? { label: "Or download the desktop app", url: DOWNLOAD_URL } : undefined;
  const footer = `You signed up for DAEX on ${signupDay(input.signedUpAtMs)}. This is a one-time email.`;
  const text = [
    heading.join(" "),
    line,
    "",
    ...[action, ...(secondary ? [secondary] : [])].map(({ label, url }) => `${label}: ${url}`),
    "",
    footer,
    `Unsubscribe: ${input.unsubscribeUrl}`,
  ].join("\n");
  const html = renderEmailPage({
    subject,
    preheader: line,
    homeUrl: DOWNLOAD_URL,
    art: "linux",
    heading,
    line,
    action,
    secondary,
    body: "",
    footer,
    footerLink: { label: "Unsubscribe", url: input.unsubscribeUrl },
  });
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Unsubscribe

export function isUnsubscribeRequest(url: URL): boolean {
  return url.pathname === UNSUBSCRIBE_PATH;
}

/** A page with up to two buttons; the first is filled, the second outlined. */
function page(status: number, title: string, body: string, forms: Array<{ action: string; label: string }> = []): Response {
  const button = forms.map((form, index) => {
    const look = index === 0 ? `border:0;background:${COLORS.violet};` : "border:1px solid rgba(201,184,255,.5);background:transparent;";
    return `<form method="post" action="${escapeHtml(form.action)}" style="margin:${index === 0 ? 24 : 12}px 0 0;"><button type="submit" style="cursor:pointer;${look}color:#fff;border-radius:12px;padding:13px 22px;font:600 15px/20px ${FONT};">${escapeHtml(form.label)}</button></form>`;
  }).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;min-height:100vh;background:${COLORS.night} url('${BAND_IMAGE_URL}') 50% 100%/cover no-repeat;"><div style="max-width:480px;margin:0 auto;padding:72px 16px;">
<img src="${LOGO_URL}" width="90" height="44" alt="DAEX" style="display:block;margin:0 0 20px;">
<div style="background:rgba(17,15,26,.88);border:1px solid rgba(201,184,255,.22);border-radius:22px;padding:32px;">
<h1 style="margin:0 0 10px;font:600 26px/32px ${FONT};letter-spacing:-.02em;color:#fff;">${escapeHtml(title)}</h1>
<p style="margin:0;font:16px/24px ${FONT};color:#c8c4d6;">${escapeHtml(body)}</p>${button}
</div></div></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" },
  });
}

/**
 * `GET /email/unsubscribe?u=&t=` shows a confirm button; `POST` (the button,
 * or a mail client's one-click unsubscribe) records the opt-out and ends a
 * waiting email. A bad or missing signature is refused the same way for an
 * unknown account and a known one.
 *
 * A lifecycle email's link adds `c=<category>`: the page then offers "Stop
 * <these>" (`scope=category`, one `email_category_opt_outs` row) and "Stop
 * all DAEX tips" (`scope=all`). A POST without `scope=category` (a mail
 * client's one-click unsubscribe, every older link) stops all tips.
 */
export async function handleUnsubscribeRequest(request: Request, env: WelcomeEmailEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  // Without the signing key a token could be forged from the public development constant.
  if (!env.DB || !env.CLOUD_CHAT_MASTER_KEY?.trim()) return page(503, "Not available right now", "Try the link again in a little while.");
  const url = new URL(request.url);
  const userId = url.searchParams.get("u")?.trim() ?? "";
  const token = url.searchParams.get("t")?.trim() ?? "";
  const valid = userId.length > 0 && userId.length <= 512 && token.length > 0
    && constantTimeEqual(token, await unsubscribeToken(env, userId));
  if (!valid) return page(400, "This link doesn’t work", "It’s incomplete or was changed. Open the unsubscribe link from the email again.");
  const category = lifecycleCategoryOf(url.searchParams.get("c"));
  const scoped = (scope: "category" | "all") => {
    const query = new URLSearchParams(url.search);
    query.set("scope", scope);
    return `${UNSUBSCRIBE_PATH}?${query.toString()}`;
  };
  if (request.method === "GET") {
    if (category) {
      return page(200, "Unsubscribe from DAEX emails?", "Billing and account notices still come.", [
        { action: scoped("category"), label: `Stop ${CATEGORY_LABELS[category]}` },
        { action: scoped("all"), label: "Stop all DAEX tips" },
      ]);
    }
    return page(200, "Unsubscribe from DAEX tips?", "Billing and account notices still come.", [{ action: `${UNSUBSCRIBE_PATH}${url.search}`, label: "Unsubscribe" }]);
  }
  const now = Date.now();
  // Only an account that still has an email row (the welcome email's or a
  // lifecycle email's): a deleted account's rows are gone, and an old link
  // must not write its id back.
  const hasEmailRow = "(exists (select 1 from welcome_emails where user_id = ?) or exists (select 1 from lifecycle_email_log where user_id = ?))";
  if (category && url.searchParams.get("scope") === "category") {
    await env.DB.prepare(`
      insert into email_category_opt_outs (user_id, category, opted_out_at)
      select ?, ?, ? where ${hasEmailRow}
      on conflict(user_id, category) do nothing
    `).bind(userId, category, now, userId, userId).run();
    logCloud("lifecycle_email.unsubscribed", { category });
    return page(200, "You’re unsubscribed", `DAEX won’t send you ${CATEGORY_LABELS[category]} again. Billing and account notices still come.`);
  }
  await env.DB.batch([
    env.DB.prepare(`
      insert into email_opt_outs (user_id, opted_out_at)
      select ?, ? where ${hasEmailRow}
      on conflict(user_id) do nothing
    `).bind(userId, now, userId, userId),
    env.DB.prepare("update welcome_emails set finished_at = ?, outcome = 'skipped_opted_out' where user_id = ? and finished_at is null").bind(now, userId),
  ]);
  logCloud("welcome_email.unsubscribed");
  return page(200, "You’re unsubscribed", "Billing and account notices still come.");
}
