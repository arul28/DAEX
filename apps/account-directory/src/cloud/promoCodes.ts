import { captureCloudPromo, type CloudWaitUntil } from "./analytics";
import { CLOUD_PROMO_REASON, CLOUD_REFERRAL_ENTER_DAYS, type CloudInviteRefusalReason, type CloudPromoUse } from "./contract";
import { fail, json } from "./http";
import { parseCloudCode } from "./inviteCode";
import { GRANT_LANDED_SQL, accountRules, loadAccount, logCloud, readableAccountCreatedAt, reportCloudFailure, type CloudEnv } from "./store";

/**
 * Promo codes (README, "Referrals and the free plan"): one per ad theme, each
 * worth DAEX Cloud credits that never expire.
 *
 * - A code is entered where a friend's invite is (`POST
 *   /cloud/referrals/redeem`, `referrals.ts`), or arrives with the sign-up
 *   that followed an ad's link (`redeemCodeAtSignUp`, the Clerk webhook).
 * - One code per account: a friend's invite or a promo code, whichever is
 *   accepted first. The row's primary key and the two inserts' checks of each
 *   other's table hold it under requests at once (D1 runs one write at a time).
 * - Only in the first 30 days of the DAEX account, as for invites: the codes
 *   are public, and they are for new people.
 * - The owner's switch and cap (`cloud_promo_codes.enabled`, `max_uses`) are
 *   read inside the accepting insert, so the last use under a cap goes to one
 *   account. They stop new uses only: an accepted code keeps its promise.
 * - The credits land on the account's first DAEX Cloud use: a computer, Mac or
 *   iPhone it started, or a saved cloud chat. That is after the start's own
 *   checks, so a code never gets around the free plan's rules. Each start and
 *   chat save asks, and so does each account read (`payPromoQuietly`), so a
 *   payment that failed is made by the next one.
 * - Each computer pays for one account, also after that account is deleted:
 *   the ones it was seen on when the code paid, and each it is seen on later
 *   (`keepPaidPromoComputer`), as after a web sign-up that sent no computer.
 */

const ENTER_WINDOW_MS = CLOUD_REFERRAL_ENTER_DAYS * 24 * 60 * 60_000;

type Ctx = { now: number; waitUntil: CloudWaitUntil };

const CREATED_AT_SCOPE = {
  failureEvent: "cloud.promo.clerk_read_failed",
  fingerprint: "cloud-promo-codes",
  fallbackEvent: "cloud.promo.created_at_fallback",
} as const;

export type PromoRedeemOutcome =
  | { ok: true }
  | { ok: false; reason: CloudInviteRefusalReason; message: string }
  /** No answer yet: the account's age couldn't be read, so the app keeps the code and tries again. */
  | { ok: false; reason: "age_unknown"; message: string };

type RedemptionRow = { code: string; milli: number; state: string };

export function promoUseOf(row: RedemptionRow): CloudPromoUse {
  return { code: row.code, milli: Number(row.milli) || 0, state: row.state === "paid" || row.state === "refused" ? row.state : "pending" };
}

/** The promo code the account used, or null. */
export async function readPromoUse(env: CloudEnv, userId: string): Promise<CloudPromoUse | null> {
  const row = await env.DB.prepare("select code, milli, state from cloud_promo_redemptions where user_id = ?").bind(userId).first<RedemptionRow>();
  return row ? promoUseOf(row) : null;
}

/** On, and under its cap. A use whose credits were refused doesn't count. */
const OPEN_SQL = `c.enabled = 1 and (c.max_uses is null
  or (select count(*) from cloud_promo_redemptions u where u.code = c.code and u.state <> 'refused') < c.max_uses)`;

/** A promo code that can be used now, or null (unknown, off, or at its cap). */
export async function openPromoCode(env: CloudEnv, code: string): Promise<{ code: string; milli: number } | null> {
  return env.DB.prepare(`select c.code, c.milli from cloud_promo_codes c where c.code = ? and ${OPEN_SQL}`).bind(code).first<{ code: string; milli: number }>();
}

/** SQL: a computer this account was seen on already paid another account's promo code. Takes the account twice. */
const COMPUTER_PAID_ANOTHER_SQL = `exists (
  select 1 from cloud_promo_computers p join cloud_account_computers a on a.computer_hash = p.computer_hash
  where a.user_id = ? and p.user_id <> ?)`;

/**
 * SQL: the computer rule keeps this account from being paid, by its promo
 * computers or the free plan's refusal. Read inside the deciding write, since
 * a refusal can land or lift at any moment. Takes the account three times.
 */
const COMPUTER_USED_SQL = `(${COMPUTER_PAID_ANOTHER_SQL}
  or exists (select 1 from cloud_accounts where user_id = ? and free_refused_at is not null))`;

export async function computerPaidAnother(env: CloudEnv, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(`select ${COMPUTER_PAID_ANOTHER_SQL} as used`).bind(userId, userId).first<{ used: number }>();
  return row?.used === 1;
}

/** Keeps a computer an account was just first seen on from paying another account, when this one's code already paid. */
export function keepPaidPromoComputer(env: CloudEnv, userId: string, computerHash: string, now: number): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_promo_computers (computer_hash, user_id, claimed_at)
    select ?1, user_id, ?2 from cloud_promo_redemptions
    where user_id = ?3 and state = 'paid'
      and exists (select 1 from cloud_account_computers where user_id = ?3 and computer_hash = ?1)
    on conflict (computer_hash) do nothing
  `).bind(computerHash, now, userId);
}

/** What an account that already has a promo code hears when it enters another code of either kind. */
export const promoUsedMessage = (code: string): string => `You've already used ${code}`;

/** No answer to a code of either kind: the account's age couldn't be read, so the app keeps the code and tries again. */
export const AGE_UNKNOWN_MESSAGE = "Couldn't check this code. Try again soon.";

/**
 * Accepts `code` for the account, or says why not. Writes at most one row.
 * The same code again is the one it has (an app retrying after a lost answer).
 */
export async function redeemPromoCode(env: CloudEnv, userId: string, code: string, via: "app" | "sign_up", ctx: Ctx & { signedUpAt?: number }): Promise<PromoRedeemOutcome> {
  const account = await loadAccount(env, userId, ctx.now);
  const promo = await env.DB.prepare("select milli, enabled from cloud_promo_codes where code = ?").bind(code).first<{ milli: number; enabled: number }>();
  const refuse = (reason: CloudInviteRefusalReason, message: string): PromoRedeemOutcome => {
    // What a person typed is never logged or sent: only a code DAEX made.
    const known = promo ? { code } : {};
    logCloud("cloud.promo.code_refused", { userId, reason, via, ...known });
    captureCloudPromo(env, ctx.waitUntil, userId, { step: "refused", reason, via, ...known }, ctx.now);
    return { ok: false, reason, message };
  };
  const alreadyHas = async (): Promise<PromoRedeemOutcome | null> => {
    const own = await readPromoUse(env, userId);
    if (own) return own.code === code ? { ok: true } : refuse("code_used", promoUsedMessage(own.code));
    const invited = await env.DB.prepare("select 1 as invited from cloud_referrals where friend_user_id = ?").bind(userId).first();
    return invited ? refuse("already_referred", "You've already used an invite") : null;
  };
  const before = await alreadyHas();
  if (before) return before;
  const ended = "This code has ended";
  if (!promo || account.deleted_at != null) return refuse("unknown_code", "DAEX doesn't know this code");
  if (promo.enabled !== 1) return refuse("code_ended", ended);
  // A sign-up's own event says when it was: one delivered again much later is no new account.
  const createdAt = await readableAccountCreatedAt(env, account, ctx.now, CREATED_AT_SCOPE) ?? ctx.signedUpAt ?? null;
  if (createdAt == null && via === "app") {
    logCloud("cloud.promo.age_unknown", { userId, code });
    return { ok: false, reason: "age_unknown", message: AGE_UNKNOWN_MESSAGE };
  }
  if (createdAt != null && ctx.now >= createdAt + ENTER_WINDOW_MS) return refuse("too_late", "Codes are for new accounts");
  // Said now, with nothing written. A lifted free-plan refusal opens codes again; a computer that paid another account's
  // code does not, or leaving it (a browser sends no computer) would be enough to be paid twice.
  if (account.free_refused_at != null || await computerPaidAnother(env, userId)) {
    return refuse("computer_used", "This computer already got free credits");
  }
  const inserted = await env.DB.prepare(`
    insert into cloud_promo_redemptions (user_id, code, milli, state, redeemed_at)
    select ?, c.code, c.milli, 'pending', ? from cloud_promo_codes c
    where c.code = ? and ${OPEN_SQL}
      and not exists (select 1 from cloud_referrals where friend_user_id = ?)
      and not exists (select 1 from cloud_accounts where user_id = ? and deleted_at is not null)
    on conflict (user_id) do nothing
  `).bind(userId, ctx.now, code, userId, userId).run();
  if ((inserted.meta.changes ?? 0) !== 1) {
    // Another request of this account, the owner's switch, or the last use under the cap came first.
    const raced = await alreadyHas();
    if (raced) return raced;
    const latest = await env.DB.prepare("select enabled from cloud_promo_codes where code = ?").bind(code).first<{ enabled: number }>();
    return latest?.enabled === 1
      ? refuse("code_used_up", "This code has run out")
      : refuse("code_ended", ended);
  }
  logCloud("cloud.promo.code_accepted", { userId, code, via });
  captureCloudPromo(env, ctx.waitUntil, userId, { step: "redeemed", code, milli: promo.milli, via }, ctx.now);
  return { ok: true };
}

/**
 * SQL: the account has used DAEX Cloud: a computer or Mac that was made, an
 * iPhone session, or a saved cloud chat. Takes the account three times.
 */
const USED_CLOUD_SQL = `(exists (select 1 from cloud_computers where user_id = ? and instance_id not like 'pending:%')
  or exists (select 1 from cloud_phones where user_id = ?)
  or exists (select 1 from cloud_chat_copies where user_id = ?))`;

/** `unknown`: it failed, perhaps after the credits landed. */
export type PromoPayOutcome = "none" | "paid" | "refused" | "unknown";

/**
 * Pays the account's accepted code once it has used DAEX Cloud, or refuses it
 * for a computer that already paid another account. Safe to call any number of
 * times, at once too: only the request whose token moved the row out of
 * `pending` writes the grant, all in one transaction.
 */
export async function payPromoIfDue(env: CloudEnv, userId: string, ctx: Ctx): Promise<PromoPayOutcome> {
  const due = await env.DB.prepare(`
    select code, milli from cloud_promo_redemptions where user_id = ? and state = 'pending' and ${USED_CLOUD_SQL}
  `).bind(userId, userId, userId, userId).first<{ code: string; milli: number }>();
  if (!due) return "none";
  const account = await loadAccount(env, userId, ctx.now);
  // Burst-held or GitHub-held Free accounts keep their accepted code pending until the hold clears (or they upgrade).
  if (account.deleted_at != null || (accountRules(account) === "free" && account.free_github_hold != null)) return "none";
  const token = crypto.randomUUID();
  const mine = "exists (select 1 from cloud_promo_redemptions where user_id = ? and pay_token = ?)";
  await env.DB.batch([
    env.DB.prepare(`
      update cloud_promo_redemptions set state = 'paid', decided_at = ?, pay_token = ?
      where user_id = ? and state = 'pending' and not ${COMPUTER_USED_SQL}
        and not exists (select 1 from cloud_accounts where user_id = ? and deleted_at is not null)
    `).bind(ctx.now, token, userId, userId, userId, userId, userId),
    env.DB.prepare(`
      insert into cloud_promo_computers (computer_hash, user_id, claimed_at)
      select computer_hash, user_id, ? from cloud_account_computers where user_id = ? and ${mine}
      on conflict (computer_hash) do nothing
    `).bind(ctx.now, userId, userId, token),
    env.DB.prepare(`
      insert into cloud_earned_hours (user_id, milli, reason, reference, created_at)
      select user_id, milli, '${CLOUD_PROMO_REASON}', code, ? from cloud_promo_redemptions where user_id = ? and pay_token = ?
      on conflict (user_id, reason, reference) do nothing
    `).bind(ctx.now, userId, token),
    // The balance from the grants themselves. Credits back after 0 restart the 30-day delete clock, as any do.
    env.DB.prepare(`${GRANT_LANDED_SQL} where user_id = ? and ${mine}`).bind(ctx.now, ctx.now, userId, userId, token),
  ]);
  const after = await env.DB.prepare("select state, pay_token from cloud_promo_redemptions where user_id = ?")
    .bind(userId).first<{ state: string; pay_token: string | null }>();
  if (after?.pay_token === token) {
    logCloud("cloud.promo.paid", { userId, code: due.code, milli: due.milli });
    captureCloudPromo(env, ctx.waitUntil, userId, { step: "paid", code: due.code, milli: due.milli }, ctx.now);
    return "paid";
  }
  // Still pending: refused only while the computer rule holds in this same write. Paid by another request, or deleted, leaves nothing to refuse.
  if (after?.state !== "pending") return "none";
  const refused = await env.DB.prepare(`
    update cloud_promo_redemptions set state = 'refused', reason = 'computer_used', decided_at = ?
    where user_id = ? and state = 'pending' and ${COMPUTER_USED_SQL}
  `).bind(ctx.now, userId, userId, userId, userId).run();
  if ((refused.meta.changes ?? 0) !== 1) return "none";
  logCloud("cloud.promo.payout_refused", { userId, code: due.code, reason: "computer_used" });
  captureCloudPromo(env, ctx.waitUntil, userId, { step: "payout_refused", code: due.code, reason: "computer_used" }, ctx.now);
  return "refused";
}

/** `payPromoIfDue` for a start, a chat save or an account read, whose own answer it never changes. Never throws. */
export async function payPromoQuietly(env: CloudEnv, userId: string, ctx: Ctx): Promise<PromoPayOutcome> {
  try {
    return await payPromoIfDue(env, userId, ctx);
  } catch (error) {
    reportCloudFailure("cloud.promo.pay_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-promo-codes");
    return "unknown";
  }
}

/**
 * The promo code a new account's sign-up carried (`unsafe_metadata.daex_signup_code`:
 * an ad's link, through the web app's or the desktop's sign-in). The person
 * can write that metadata, so it is only what they could type themselves, and
 * every rule is checked here. Throws when the database does, so the webhook is
 * delivered again; a repeat finds the code already accepted.
 */
export async function redeemCodeAtSignUp(env: CloudEnv, userId: string, raw: unknown, ctx: Ctx & { signedUpAt?: number }): Promise<void> {
  const parsed = parseCloudCode(raw);
  if (parsed?.kind === "promo") await redeemPromoCode(env, userId, parsed.code, "sign_up", ctx);
}

/* ---- The owner's route ---- */

export const OWNER_PROMO_PATH = "/cloud/owner/promo";
/** Thousandths in one shown credit (`CREDIT_SCALE`): 300 credits are 30,000. */
const MILLI_PER_CREDIT = 100;
const MAX_CREDITS = 1_000;

type PromoCountsRow = { code: string; milli: number; enabled: number; max_uses: number | null; waiting: number; paid: number; refused: number };

/**
 * `POST /cloud/owner/promo` `{ code?, credits?, enabled?, maxUses? }`
 * (`scripts/cloud-owner.mjs promo`): with a code, makes it (it needs
 * `credits`, as the app shows them) or changes what is given (`maxUses: null`
 * lifts the cap). Always answers every code with its uses. No deploy.
 */
export async function handleOwnerPromo(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  if (body.code !== undefined) {
    const parsed = parseCloudCode(body.code);
    if (parsed?.kind !== "promo") return fail("bad_request", "A code is 4 to 24 letters and digits, and can't look like a friend's 8-character invite code.", 400);
    const { credits, enabled, maxUses } = body;
    if (credits !== undefined && !(typeof credits === "number" && Number.isSafeInteger(credits) && credits >= 1 && credits <= MAX_CREDITS)) {
      return fail("bad_request", `credits is a whole number from 1 to ${MAX_CREDITS}.`, 400);
    }
    if (enabled !== undefined && typeof enabled !== "boolean") return fail("bad_request", "enabled is true or false.", 400);
    if (maxUses !== undefined && maxUses !== null && !(typeof maxUses === "number" && Number.isSafeInteger(maxUses) && maxUses >= 0)) {
      return fail("bad_request", "maxUses is a whole number, or null for no cap.", 400);
    }
    const made = await env.DB.prepare("select milli from cloud_promo_codes where code = ?").bind(parsed.code).first<{ milli: number }>();
    if (!made && credits === undefined) return fail("bad_request", `There is no code ${parsed.code}. Name its credits to make it.`, 400);
    const milli = credits === undefined ? made!.milli : credits * MILLI_PER_CREDIT;
    // Only what was named changes, so two commands at once can't undo each other (a credits change never turns a code back on).
    const named = [
      ...(credits === undefined ? [] : ["milli"]),
      ...(enabled === undefined ? [] : ["enabled"]),
      ...(maxUses === undefined ? [] : ["max_uses"]),
      "updated_at",
    ].map((column) => `${column} = excluded.${column}`).join(", ");
    await env.DB.prepare(`
      insert into cloud_promo_codes (code, milli, enabled, max_uses, created_at, updated_at) values (?, ?, ?, ?, ?, ?)
      on conflict (code) do update set ${named}
    `).bind(parsed.code, milli, enabled === false ? 0 : 1, maxUses ?? null, now, now).run();
    logCloud("cloud.owner_promo_changed", { code: parsed.code, credits, enabled, maxUses });
  }
  const { results } = await env.DB.prepare(`
    select c.code, c.milli, c.enabled, c.max_uses,
      (select count(*) from cloud_promo_redemptions u where u.code = c.code and u.state = 'pending') as waiting,
      (select count(*) from cloud_promo_redemptions u where u.code = c.code and u.state = 'paid') as paid,
      (select count(*) from cloud_promo_redemptions u where u.code = c.code and u.state = 'refused') as refused
    from cloud_promo_codes c order by c.code
  `).all<PromoCountsRow>();
  return json({
    ok: true,
    codes: results.map((row) => ({
      code: row.code,
      credits: row.milli / MILLI_PER_CREDIT,
      enabled: row.enabled === 1,
      maxUses: row.max_uses,
      waiting: row.waiting,
      paid: row.paid,
      refused: row.refused,
    })),
  });
}
