import { captureCloudReferral, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_DELETED_ACCOUNT_PREFIX,
  CLOUD_INVITE_ALPHABET,
  CLOUD_INVITE_CODE_LENGTH,
  CLOUD_PATHS,
  CLOUD_REFERRAL_ENTER_DAYS,
  CLOUD_REFERRAL_FRIEND_REASON,
  CLOUD_REFERRAL_REFERRER_REASON,
  CLOUD_REFERRAL_REWARD_LIMIT,
  CLOUD_REFERRAL_REWARD_MILLI,
  cloudInviteLink,
  parseCloudCode,
  type CloudInviteLookup,
  type CloudInviteRedeemResult,
  type CloudInviteRefusalReason,
  type CloudReferralSummary,
} from "./contract";
import { OPEN_CLOUD_SETTINGS_URL, readClerkUser, sendCloudEmail } from "./email";
import { ACCOUNT_DELETED_MESSAGE, DELETION_RECORDED_SQL, deletionRecorded } from "./deletedAccount";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { isCloudBlocked } from "./blocks";
import { NETWORK_COUNTS, noteFreeNetwork } from "./freeNetworks";
import { isUnverifiedFreeAccount } from "./freePlanGithub";
import type { GravityEnv } from "./gravity";
import { CREDIT_SCALE, SHOWN_CREDIT_MILLI } from "./plans";
import { pricingV3Mode, pricingV3Reaches } from "./sponsoredSwitch";
import { AGE_UNKNOWN_MESSAGE, computerPaidAnother, openPromoCode, payPromoQuietly, promoUseOf, promoUsedMessage, readPromoUse, redeemPromoCode } from "./promoCodes";
import { checkDeviceRateLimit } from "../deviceAuthorization";
import { GRANT_LANDED_SQL, PAID_RULES_SQL, accountRules, loadAccount, logCloud, readableAccountCreatedAt, reportCloudFailure, takeRequest, type AccountRow, type CloudEnv } from "./store";

/**
 * The referral program (README, "Referrals and the free plan"), and the one
 * route that enters a code of either kind: a friend's invite, or an ad's promo
 * code (`promoCodes.ts`). An account takes one code, never both.
 *
 * - Each account has one invite code (`cloud_invite_codes`), made the first
 *   time its summary is built, and the link `https://ade-app.dev/invite/<code>`.
 * - A friend enters the link or the code (`POST /cloud/referrals/redeem`)
 *   within 30 days of creating their ADE account. One referrer per account,
 *   never changed (the friend is `cloud_referrals`' primary key); not their own.
 * - The reward, 20 hours to both, is paid when the friend's first chat runs
 *   on an ADE Cloud computer. The server sees that as a saved part of any
 *   chat from one of the friend's computers (`chats.ts`, which only a
 *   computer the account owns can write; every save asks, so a reward that
 *   failed is retried by the next one), or, when the friend already had one
 *   before entering the code, at the redeem itself. Either way a free or a
 *   paid plan counts.
 * - A referrer gets at most 10 rewards ever; past that the friend still gets 20.
 * - No reward when the two accounts were seen on one computer, or when the
 *   friend's computer already gave another account its free hours: the
 *   referral is `refused` with that reason.
 * - Race-safe: the reward is one batch (one transaction on D1) that moves the
 *   referral out of `pending` with a fresh token and grants only under that
 *   token; grants are unique per (account, reason, friend), and the referrer's
 *   grant counts its earlier ones in the same statement, so two first chats at
 *   once pay once and the cap holds.
 */

const DAY_MS = 24 * 60 * 60_000;
const ENTER_WINDOW_MS = CLOUD_REFERRAL_ENTER_DAYS * DAY_MS;
/** A referrer who reaches the cap this soon after their first reward is reported. */
const CAP_FAST_MS = 7 * DAY_MS;
/** Friends seen on one computer past which a redeem is reported as abuse-shaped. */
const MANY_FRIENDS_ONE_COMPUTER = 3;
const CODE_ATTEMPTS = 6;

type Ctx = { now: number; waitUntil: CloudWaitUntil };

/* ---- Codes ---- */

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CLOUD_INVITE_CODE_LENGTH));
  // 31 letters: a byte modulo 31 is biased by under 1%, which only makes some codes a little likelier.
  return [...bytes].map((byte) => CLOUD_INVITE_ALPHABET[byte % CLOUD_INVITE_ALPHABET.length]).join("");
}

/** A deleted account has no code. A clash with another account's code tries a new one. */
export async function ensureInviteCode(env: CloudEnv, userId: string, now: number): Promise<string | null> {
  const read = () => env.DB.prepare(`
    select (select code from cloud_invite_codes where user_id = ?1) as code where not ${DELETION_RECORDED_SQL}
  `).bind(userId).first<{ code: string | null }>();
  let row = await read();
  for (let attempt = 0; row && !row.code && attempt < CODE_ATTEMPTS; attempt += 1) {
    // `do nothing` on either key: a second request making this account's code at once keeps the first.
    await env.DB.prepare(`
      insert into cloud_invite_codes (user_id, code, created_at)
      select ?1, ?2, ?3 where not ${DELETION_RECORDED_SQL} on conflict do nothing
    `).bind(userId, randomCode(), now).run();
    row = await read();
  }
  if (row && !row.code) throw new Error("invite_code_unavailable");
  return row?.code ?? null;
}

const REFERRAL_CREATED_AT_SCOPE = {
  failureEvent: "cloud.referral.clerk_read_failed",
  fingerprint: "cloud-referrals",
  fallbackEvent: "cloud.referral.created_at_fallback",
} as const;

/* ---- The summary ---- */

/** Everything `CloudReferralSummary` needs that isn't the code, in one read. */
type SummaryRow = {
  joined: number;
  rewarded: number;
  referred_state: string | null;
  referral_milli: number;
  has_claim: number | null;
  promo_code: string | null;
  promo_milli: number | null;
  promo_state: string | null;
};

export async function readSummaryRow(env: CloudEnv, userId: string): Promise<SummaryRow> {
  const row = await env.DB.prepare(`
    select
      (select count(*) from cloud_referrals where referrer_user_id = ?) as joined,
      (select coalesce(sum(referrer_rewarded), 0) from cloud_referrals where referrer_user_id = ?) as rewarded,
      (select state from cloud_referrals where friend_user_id = ?) as referred_state,
      (select coalesce(sum(milli), 0) from cloud_earned_hours where user_id = ? and reason in ('${CLOUD_REFERRAL_REFERRER_REASON}', '${CLOUD_REFERRAL_FRIEND_REASON}')) as referral_milli,
      (select 1 from cloud_free_plan_claims where user_id = ?) as has_claim,
      p.code as promo_code, p.milli as promo_milli, p.state as promo_state
    from (select 1) left join cloud_promo_redemptions p on p.user_id = ?
  `).bind(userId, userId, userId, userId, userId, userId).first<SummaryRow>();
  return row ?? { joined: 0, rewarded: 0, referred_state: null, referral_milli: 0, has_claim: null, promo_code: null, promo_milli: null, promo_state: null };
}

/** The account's referral summary; `row` when the caller already read it. */
export async function referralSummary(env: CloudEnv, account: AccountRow, now: number, row?: SummaryRow): Promise<CloudReferralSummary | null> {
  const [code, facts] = await Promise.all([ensureInviteCode(env, account.user_id, now), row ? Promise.resolve(row) : readSummaryRow(env, account.user_id)]);
  if (!code) return null;
  const hasReferrer = facts.referred_state != null;
  const promo = facts.promo_code ? promoUseOf({ code: facts.promo_code, milli: facts.promo_milli ?? 0, state: facts.promo_state ?? "pending" }) : null;
  // Clerk is asked only while the answer can matter: no code of either kind yet.
  const createdAt = hasReferrer || promo ? null : await readableAccountCreatedAt(env, account, now, REFERRAL_CREATED_AT_SCOPE);
  const until = createdAt == null ? null : createdAt + ENTER_WINDOW_MS;
  // Only a code that could be taken is offered: the rules `redeemPromoCode` refuses by.
  const canEnterCode = until != null && now < until && account.free_refused_at == null && !await computerPaidAnother(env, account.user_id);
  const rewardsPaid = Number(facts.rewarded) || 0;
  return {
    code,
    link: cloudInviteLink(code),
    friendsJoined: Number(facts.joined) || 0,
    rewardsPaid,
    rewardsLeft: Math.max(0, CLOUD_REFERRAL_REWARD_LIMIT - rewardsPaid),
    rewardLimit: CLOUD_REFERRAL_REWARD_LIMIT,
    rewardMilli: CLOUD_REFERRAL_REWARD_MILLI,
    hoursEarnedMilli: Number(facts.referral_milli) || 0,
    canEnterCode,
    enterCodeUntil: until,
    hasReferrer,
    referredState: facts.referred_state === "pending" || facts.referred_state === "rewarded" || facts.referred_state === "refused" ? facts.referred_state : null,
    promo,
  };
}

/* ---- Redeem ---- */

const accountDeleted = () => fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);

// An erasure can be waiting on provider cleanup while the code still exists.
const INVITE_OWNER_SQL = `select i.user_id from cloud_invite_codes i where i.code = ?
  and not exists (select 1 from account_erasures e where e.user_id = i.user_id)
  and not exists (select 1 from cloud_accounts a where a.user_id = i.user_id and a.deleted_at is not null)`;

const REFUSALS: Record<CloudInviteRefusalReason, { status: number; message: string }> = {
  invalid_code: { status: 400, message: "That isn't a code or an invite link" },
  unknown_code: { status: 404, message: "DAEX doesn't know this code" },
  own_code: { status: 400, message: "That's your own invite" },
  already_referred: { status: 409, message: "You've already used an invite" },
  mutual: { status: 409, message: "This friend already used your invite" },
  too_late: { status: 403, message: "Codes are for new accounts" },
  rate_limited: { status: 429, message: "Too many tries. Wait a minute." },
  code_used: { status: 409, message: "You've already used a code" },
  code_ended: { status: 410, message: "This code has ended" },
  code_used_up: { status: 410, message: "This code has run out" },
  computer_used: { status: 403, message: "This computer already got free credits" },
};

function refused(env: CloudEnv, userId: string, reason: CloudInviteRefusalReason, ctx: Ctx, sentence?: string): Response {
  logCloud("cloud.referral.code_refused", { userId, reason });
  captureCloudReferral(env, ctx.waitUntil, userId, { step: "code_entered", result: "refused", reason }, reason, ctx.now);
  const { status, message } = REFUSALS[reason];
  return fail("invite_refused", sentence ?? message, status, { reason });
}

/** A promo code entered where an invite is (`promoCodes.ts`), paid at once when the account already used DAEX Cloud. */
async function redeemPromo(env: CloudEnv, userId: string, code: string, ctx: Ctx): Promise<Response> {
  const outcome = await redeemPromoCode(env, userId, code, "app", ctx);
  if (!outcome.ok && outcome.reason === "age_unknown") return fail("account_age_unknown", outcome.message, 503);
  if (!outcome.ok) return fail("invite_refused", outcome.message, REFUSALS[outcome.reason].status, { reason: outcome.reason });
  // A failed payment never loses the accepted code: the next account read pays it.
  const rewarded = (await payPromoQuietly(env, userId, ctx)) === "paid";
  const referral = await referralSummary(env, await loadAccount(env, userId, ctx.now), ctx.now);
  if (!referral) return accountDeleted();
  // An app from before promo codes names `rewardMilli` in its "added" notice, so here it is the code's own amount.
  return json({ result: "accepted", rewarded, referral: { ...referral, rewardMilli: referral.promo?.milli ?? referral.rewardMilli } } satisfies CloudInviteRedeemResult);
}

async function redeem(request: Request, env: CloudEnv, userId: string, ctx: Ctx): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  if (!await takeRequest(env, userId, "referral_redeem", ctx.now)) return refused(env, userId, "rate_limited", ctx);
  const entered = parseCloudCode(body.code);
  if (!entered) return refused(env, userId, "invalid_code", ctx);
  if (entered.kind === "promo") return redeemPromo(env, userId, entered.code, ctx);
  const { code } = entered;
  const owner = await env.DB.prepare(INVITE_OWNER_SQL).bind(code).first<{ user_id: string }>();
  // A blocked inviter has no code to give: the same answer as no code at all.
  if (!owner || await isCloudBlocked(env, owner.user_id)) return refused(env, userId, "unknown_code", ctx);
  if (owner.user_id === userId) return refused(env, userId, "own_code", ctx);
  const account = await loadAccount(env, userId, ctx.now);
  await noteFreeNetwork(env as GravityEnv, request, account, ctx.now);
  const taken = await env.DB.prepare("select referrer_user_id from cloud_referrals where friend_user_id = ?").bind(userId).first<{ referrer_user_id: string }>();
  if (taken) {
    // The same code again (an app retrying after a lost answer) is the invite it already has: accepted, nothing written.
    if (taken.referrer_user_id !== owner.user_id) return refused(env, userId, "already_referred", ctx);
    const referral = await referralSummary(env, account, ctx.now);
    if (!referral) return accountDeleted();
    return json({ result: "accepted", rewarded: false, referral } satisfies CloudInviteRedeemResult);
  }
  // One code per account: a promo code it has keeps every invite out.
  const promo = await readPromoUse(env, userId);
  if (promo) return refused(env, userId, "code_used", ctx, promoUsedMessage(promo.code));
  // Two accounts can't refer each other: that would pay each of them twice.
  if (await env.DB.prepare("select 1 as mutual from cloud_referrals where friend_user_id = ? and referrer_user_id = ?").bind(owner.user_id, userId).first()) {
    return refused(env, userId, "mutual", ctx);
  }
  const createdAt = await readableAccountCreatedAt(env, account, ctx.now, REFERRAL_CREATED_AT_SCOPE);
  if (createdAt == null) {
    logCloud("cloud.referral.age_unknown", { userId });
    return fail("account_age_unknown", AGE_UNKNOWN_MESSAGE, 503);
  }
  if (ctx.now >= createdAt + ENTER_WINDOW_MS) return refused(env, userId, "too_late", ctx);
  // The primary key keeps one referrer however many redeems race here, a
  // promo code accepted meanwhile keeps this out, and the reverse-pair check runs inside the same statement, so two accounts
  // entering each other's codes at once can't both be saved.
  const networkShared = await shareNetwork(env, userId, owner.user_id, ctx.now);
  const inserted = await env.DB.prepare(`
    insert into cloud_referrals (friend_user_id, referrer_user_id, entered_at, state, same_network)
    select ?1, ?2, ?3, 'pending', ?4
    where not ${DELETION_RECORDED_SQL} and ?2 = (${INVITE_OWNER_SQL})
      and not exists (select 1 from cloud_referrals where friend_user_id = ?2 and referrer_user_id = ?1)
      and not exists (select 1 from cloud_promo_redemptions where user_id = ?1)
    on conflict (friend_user_id) do nothing
  `).bind(userId, owner.user_id, ctx.now, networkShared ? 1 : 0, code).run();
  if ((inserted.meta.changes ?? 0) !== 1) {
    if (await deletionRecorded(env, userId)) return accountDeleted();
    if (!await env.DB.prepare(INVITE_OWNER_SQL).bind(code).first()) return refused(env, userId, "unknown_code", ctx);
    const racedPromo = await readPromoUse(env, userId);
    if (racedPromo) return refused(env, userId, "code_used", ctx, promoUsedMessage(racedPromo.code));
    const mutual = await env.DB.prepare("select 1 as mutual from cloud_referrals where friend_user_id = ? and referrer_user_id = ?").bind(owner.user_id, userId).first();
    return refused(env, userId, mutual ? "mutual" : "already_referred", ctx);
  }
  logCloud("cloud.referral.code_accepted", { userId, referrerUserId: owner.user_id });
  captureCloudReferral(env, ctx.waitUntil, userId, { step: "code_entered", result: "accepted" }, "accepted", ctx.now);
  await reportManyFriendsOnOneComputer(env, userId);
  // A friend whose first cloud chat already ran is rewarded now.
  const ranCloudChat = await env.DB.prepare("select 1 as ran from cloud_chat_copies where user_id = ? limit 1").bind(userId).first();
  const rewarded = ranCloudChat ? (await rewardReferralIfDue(env, userId, ctx)) === "rewarded" : false;
  const referral = await referralSummary(env, await loadAccount(env, userId, ctx.now), ctx.now);
  if (!referral) return accountDeleted();
  return json({ result: "accepted", rewarded, referral } satisfies CloudInviteRedeemResult);
}

/** Abuse-shaped: three or more friends seen on one computer this friend was seen on. */
async function reportManyFriendsOnOneComputer(env: CloudEnv, friendId: string): Promise<void> {
  const row = await env.DB.prepare(`
    select count(distinct r.friend_user_id) as friends from cloud_referrals r
    join cloud_account_computers c on c.user_id = r.friend_user_id
    where c.computer_hash in (select computer_hash from cloud_account_computers where user_id = ?)
  `).bind(friendId).first<{ friends: number }>();
  if ((row?.friends ?? 0) >= MANY_FRIENDS_ONE_COMPUTER) {
    reportCloudFailure("cloud.referral.many_friends_one_computer", { userId: friendId, friends: row?.friends }, "cloud-referrals");
  }
}

const FARM_REFERRAL_ACCOUNTS_ON_IP = 3;
const NETWORK_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** True when friend and referrer share a recorded sign-up IP, recent unverified/free network prefix, or sponsored viewer IP. */
async function shareNetwork(env: CloudEnv, friendId: string, referrerId: string, now: number): Promise<boolean> {
  const since = now - NETWORK_LOOKBACK_MS;
  const row = await env.DB.prepare(`
    select (
      exists (
        select 1 from cloud_signup_ips f
        join cloud_signup_ips r on r.ip_hash = f.ip_hash
        where f.user_id = ?1 and r.user_id = ?2
      )
      or exists (
        select 1 from cloud_unverified_ip_accounts f
        join cloud_unverified_ip_accounts r on r.ip_prefix_hash = f.ip_prefix_hash
        where f.user_id = ?1 and r.user_id = ?2
      )
      or exists (
        select 1 from cloud_free_ip_accounts f
        join cloud_free_ip_accounts r on r.ip_prefix_hash = f.ip_prefix_hash
        where f.user_id = ?1 and r.user_id = ?2
          and f.seen_at >= ?3 and r.seen_at >= ?3
          and f.counts <> ?4 and r.counts <> ?4
      )
      or exists (
        select 1 from cloud_sponsored_viewers f
        join cloud_sponsored_viewers r on r.ip = f.ip
        where f.user_id = ?1 and r.user_id = ?2 and f.ip is not null and f.ip <> ''
      )
    ) as shared
  `).bind(friendId, referrerId, since, NETWORK_COUNTS.copied).first<{ shared: number }>();
  return row?.shared === 1;
}

/**
 * True when a GitHub-verified Free referral pair sharing a network looks like a multi-account farm
 * rather than two roommates on home Wi-Fi: either >= 3 distinct Free accounts share that IP in the last 7d,
 * or either account has been observed on a pure datacenter/VPS ASN (`cloud_free_model_viewers.datacenter >= 1`,
 * covering both standard datacenter ASNs `1` and routed-`/48` budget VPS ASNs `2`).
 */
async function shareFarmFreeNetwork(env: CloudEnv, friendId: string, referrerId: string, now: number): Promise<boolean> {
  const since = now - NETWORK_LOOKBACK_MS;
  const row = await env.DB.prepare(`
    select (
      exists (
        select 1 from cloud_free_ip_accounts f
        join cloud_free_ip_accounts r on r.ip_prefix_hash = f.ip_prefix_hash
        where f.user_id = ?1 and r.user_id = ?2
          and f.seen_at >= ?3 and r.seen_at >= ?3
          and f.counts <> ?4 and r.counts <> ?4
          and (
            select count(distinct o.user_id) from cloud_free_ip_accounts o
            left join cloud_accounts a on a.user_id = o.user_id
            where o.ip_prefix_hash = f.ip_prefix_hash and o.seen_at >= ?3 and o.counts <> ?4
              and (a.user_id is null or not (${PAID_RULES_SQL}))
          ) >= ?5
      )
      or exists (
        select 1 from cloud_signup_ips f
        join cloud_signup_ips r on r.ip_hash = f.ip_hash
        where f.user_id = ?1 and r.user_id = ?2
          and (
            select count(distinct o.user_id) from cloud_signup_ips o
            left join cloud_accounts a on a.user_id = o.user_id
            where o.ip_hash = f.ip_hash and o.signed_up_at >= ?3
              and (a.user_id is null or not (${PAID_RULES_SQL}))
          ) >= ?5
      )
      or exists (
        select 1 from cloud_free_model_viewers v
        where v.user_id in (?1, ?2) and v.datacenter >= 1 and v.seen_at >= ?3
      )
    ) as farm
  `).bind(friendId, referrerId, since, NETWORK_COUNTS.copied, FARM_REFERRAL_ACCOUNTS_ON_IP).first<{ farm: number }>();
  return row?.farm === 1;
}

/* ---- Reward ---- */

export type ReferralRewardOutcome = "none" | "rewarded" | "refused";

/**
 * Pays a friend's pending referral, or refuses it for a shared computer.
 * Safe to call any number of times, at once too: only the call whose token
 * moved the row out of `pending` writes grants. Called after the friend's
 * saved cloud chat parts (each save asks, so a failed reward is retried) and at the redeem.
 */
export async function rewardReferralIfDue(env: CloudEnv, friendId: string, ctx: Ctx): Promise<ReferralRewardOutcome> {
  const referral = await env.DB.prepare("select referrer_user_id, same_network from cloud_referrals where friend_user_id = ? and state = 'pending'")
    .bind(friendId).first<{ referrer_user_id: string; same_network: number }>();
  if (!referral) return "none";
  const referrerId = referral.referrer_user_id;
  // A deleted referrer's rows are re-keyed (`accountDeletion.ts`): the friend is still paid, the referrer isn't.
  const referrerGone = referrerId.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX);
  const [friend, referrer] = await Promise.all([loadAccount(env, friendId, ctx.now), referrerGone ? null : loadAccount(env, referrerId, ctx.now)]);
  // Burst-held or GitHub-held Free accounts keep the referral pending until verified (or upgraded).
  if (accountRules(friend) === "free" && friend.free_github_hold != null) return "none";
  const shared = await env.DB.prepare(`
    select 1 as shared from cloud_account_computers f
    join cloud_account_computers r on r.computer_hash = f.computer_hash
    where f.user_id = ? and r.user_id = ? limit 1
  `).bind(friendId, referrerId).first();
  if (!shared && !referrerGone) {
    const friendUnverified = await isUnverifiedFreeAccount(env, friend);
    const friendFreeNoCard = accountRules(friend) === "free" && friend.free_card_unlocked_at == null && friend.stripe_subscription_id == null;
    if (friendUnverified || friendFreeNoCard) {
      let sameNetwork = referral.same_network === 1;
      if (!sameNetwork && await shareNetwork(env, friendId, referrerId, ctx.now)) {
        sameNetwork = true;
        await env.DB.prepare("update cloud_referrals set same_network = 1 where friend_user_id = ? and state = 'pending'")
          .bind(friendId).run();
      }
      // Unverified friends sharing the referrer's network always wait in `pending` until verified/card/paid.
      // GitHub-verified Free friends without a card also wait when the shared network is a datacenter/VPS
      // or a 3+ account farm cluster (two roommates on home Wi-Fi still pass).
      if (sameNetwork && (friendUnverified || await shareFarmFreeNetwork(env, friendId, referrerId, ctx.now))) {
        return "none";
      }
    }
  }
  const referrerHeld = referrer != null && accountRules(referrer) === "free" && referrer.free_github_hold != null;
  const skipReferrerGrant = referrerGone || referrerHeld;
  const refusal = friend.free_refused_at != null ? "friend_computer_used" : shared ? "same_computer" : null;
  if (refusal) {
    const result = await env.DB.prepare("update cloud_referrals set state = 'refused', reason = ?, decided_at = ? where friend_user_id = ? and state = 'pending'")
      .bind(refusal, ctx.now, friendId).run();
    if ((result.meta.changes ?? 0) === 1) {
      logCloud("cloud.referral.reward_refused", { userId: friendId, reason: refusal });
      captureCloudReferral(env, ctx.waitUntil, friendId, { step: "reward_refused", reason: refusal }, "reward", ctx.now);
    }
    return "refused";
  }

  const token = crypto.randomUUID();
  const mine = `exists (select 1 from cloud_referrals where friend_user_id = ? and reward_token = ?)`;
  await env.DB.batch([
    env.DB.prepare("update cloud_referrals set state = 'rewarded', rewarded_at = ?, decided_at = ?, reward_token = ? where friend_user_id = ? and state = 'pending'")
      .bind(ctx.now, ctx.now, token, friendId),
    env.DB.prepare(`
      insert into cloud_earned_hours (user_id, milli, reason, reference, created_at)
      select ?, ?, '${CLOUD_REFERRAL_FRIEND_REASON}', ?, ? where ${mine}
      on conflict (user_id, reason, reference) do nothing
    `).bind(friendId, CLOUD_REFERRAL_REWARD_MILLI, friendId, ctx.now, friendId, token),
    // The cap is counted inside this statement, in this transaction: two rewards at once can't both be the 10th.
    // A deleted or burst-held Free referrer receives no grant while the eligible friend still keeps theirs.
    env.DB.prepare(`
      insert into cloud_earned_hours (user_id, milli, reason, reference, created_at)
      select ?, ?, '${CLOUD_REFERRAL_REFERRER_REASON}', ?, ? where ${mine} and ? = 0
        and (select count(*) from cloud_earned_hours where user_id = ? and reason = '${CLOUD_REFERRAL_REFERRER_REASON}') < ?
      on conflict (user_id, reason, reference) do nothing
    `).bind(referrerId, CLOUD_REFERRAL_REWARD_MILLI, friendId, ctx.now, friendId, token, skipReferrerGrant ? 1 : 0, referrerId, CLOUD_REFERRAL_REWARD_LIMIT),
    env.DB.prepare(`
      update cloud_referrals set referrer_rewarded = exists (
        select 1 from cloud_earned_hours where user_id = ? and reason = '${CLOUD_REFERRAL_REFERRER_REASON}' and reference = ?
      ) where friend_user_id = ? and reward_token = ?
    `).bind(referrerId, friendId, friendId, token),
    // Balances from the grants themselves, so a retry or a race can't count one twice.
    // Hours back after 0: the 30-day delete clock restarts, as for any hours that come back.
    env.DB.prepare(`${GRANT_LANDED_SQL} where user_id = ? and ${mine}`).bind(ctx.now, ctx.now, friendId, friendId, token),
    // The referrer only when its grant landed: past the cap nothing came back, so its out-of-hours warning and clock stay.
    env.DB.prepare(`
      ${GRANT_LANDED_SQL} where user_id = ? and ${mine}
        and exists (select 1 from cloud_earned_hours where user_id = ? and reason = '${CLOUD_REFERRAL_REFERRER_REASON}' and reference = ?)
    `).bind(ctx.now, ctx.now, referrerId, friendId, token, referrerId, friendId),
  ]);
  const after = await env.DB.prepare("select reward_token, referrer_rewarded from cloud_referrals where friend_user_id = ?")
    .bind(friendId).first<{ reward_token: string | null; referrer_rewarded: number }>();
  if (after?.reward_token !== token) return "none";
  const referrerRewarded = after.referrer_rewarded === 1;
  logCloud("cloud.referral.reward_paid", { userId: friendId, referrerUserId: referrerId, referrerRewarded });
  captureCloudReferral(env, ctx.waitUntil, friendId, { step: "reward_paid", role: "friend", referrerRewarded }, "reward", ctx.now);
  if (!referrerGone) captureCloudReferral(env, ctx.waitUntil, referrerId, { step: "reward_paid", role: "referrer", referrerRewarded }, friendId, ctx.now);
  if (referrerRewarded) await noteCap(env, referrerId, ctx);
  // Best-effort celebratory emails so both people know their bonus credits landed.
  try {
    const formatReward = async (userId: string) => {
      const scale = await pricingV3Reaches(env as GravityEnv, userId, await pricingV3Mode(env as GravityEnv)) ? CREDIT_SCALE : 1;
      return (Math.round((CLOUD_REFERRAL_REWARD_MILLI * scale) / 100) / 10).toLocaleString("en-US");
    };
    const friendLabel = await formatReward(friendId);
    await sendCloudEmail(env, {
      userId: friendId,
      kind: "referral_reward",
      badge: { label: "REFERRAL BONUS", tone: "green" },
      subject: `Your ${friendLabel} referral bonus credits are ready`,
      preheader: `${friendLabel} bonus DAEX Cloud credits were added to your account.`,
      rows: [
        { title: "Bonus added", detail: `+${friendLabel} credits` },
        { title: "Expiration", detail: "Never expires" },
      ],
      text: `Your referral bonus of ${friendLabel} DAEX Cloud credits has been added to your account. Bonus credits never expire and apply automatically after your monthly credits.`,
      action: { label: "Open DAEX Cloud", url: OPEN_CLOUD_SETTINGS_URL },
      idempotencyKey: `referral-reward/friend/${friendId}`,
    });
    if (referrerRewarded && !referrerGone) {
      const referrerLabel = await formatReward(referrerId);
      await sendCloudEmail(env, {
        userId: referrerId,
        kind: "referral_reward",
        badge: { label: "REFERRAL BONUS", tone: "green" },
        subject: `You earned ${referrerLabel} bonus DAEX Cloud credits`,
        preheader: `A friend you invited started on DAEX Cloud — +${referrerLabel} bonus credits added.`,
        rows: [
          { title: "Reward earned", detail: `+${referrerLabel} credits` },
          { title: "Expiration", detail: "Never expires" },
        ],
        text: `A friend you invited just ran their first DAEX Cloud chat, so ${referrerLabel} bonus credits have been added to your account. Bonus credits never expire.`,
        action: { label: "Open DAEX Cloud", url: OPEN_CLOUD_SETTINGS_URL },
        idempotencyKey: `referral-reward/referrer/${friendId}`,
      });
    }
  } catch (error) {
    reportCloudFailure("cloud.referral_reward_email_failed", { userId: friendId, message: error instanceof Error ? error.message : "unknown" }, "cloud-referrals");
  }
  return "rewarded";
}

/** The referrer's 10th reward: counted, and reported when it came fast. */
async function noteCap(env: CloudEnv, referrerId: string, ctx: Ctx): Promise<void> {
  const row = await env.DB.prepare(`
    select count(*) as rewards, min(created_at) as first_at from cloud_earned_hours where user_id = ? and reason = '${CLOUD_REFERRAL_REFERRER_REASON}'
  `).bind(referrerId).first<{ rewards: number; first_at: number | null }>();
  if ((row?.rewards ?? 0) < CLOUD_REFERRAL_REWARD_LIMIT) return;
  logCloud("cloud.referral.cap_reached", { userId: referrerId });
  captureCloudReferral(env, ctx.waitUntil, referrerId, { step: "cap_reached" }, "cap", ctx.now);
  if (row?.first_at != null && ctx.now - row.first_at < CAP_FAST_MS) {
    reportCloudFailure("cloud.referral.cap_reached_fast", { userId: referrerId }, "cloud-referrals");
  }
}

/** After a chat part was saved: the friend's first cloud chat may be the one that pays the referral. Never throws. */
export async function rewardAfterCloudChat(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    await rewardReferralIfDue(env, userId, { now, waitUntil: undefined });
  } catch (error) {
    reportCloudFailure("cloud.referral.reward_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-referrals");
  }
}

/* ---- Routes ---- */

/** `/cloud/referrals` and `/cloud/referrals/redeem`, behind the `/cloud` access gate. Null for any other path. */
export async function routeReferrals(request: Request, path: string, env: CloudEnv, userId: string, ctx: Ctx): Promise<Response | null> {
  if (path === CLOUD_PATHS.referrals) {
    if (request.method !== "GET") return fail("not_found", "DAEX Cloud has no such route.", 404);
    const referral = await referralSummary(env, await loadAccount(env, userId, ctx.now), ctx.now);
    return referral ? json(referral) : accountDeleted();
  }
  if (path === CLOUD_PATHS.referralsRedeem) {
    if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
    if (await deletionRecorded(env, userId)) return accountDeleted();
    return redeem(request, env, userId, ctx);
  }
  return null;
}

/* ---- The public invite lookup, for the website's invite page ---- */

const LOOKUP_PREFIX = "/invites/";
/** Lookups one address may make in a minute (the device sign-in's limiter, with its own scope). */
const LOOKUPS_PER_MINUTE = 30;
const firstNames = new Map<string, { at: number; firstName: string | null }>();
const FIRST_NAME_TTL_MS = 10 * 60_000;

export function isInviteLookupRequest(url: URL): boolean {
  return url.pathname.startsWith(LOOKUP_PREFIX);
}

/**
 * `GET /invites/<code>`: the inviter's first name for the invite page, and
 * nothing else. "Not found" for a code nobody has and for an inviter the
 * owner blocked, so the page can't tell the two apart. For a promo code that
 * can be used now, what it gives instead; one that can't is "not found" too.
 */
export async function handleInviteLookup(request: Request, env: CloudEnv): Promise<Response> {
  const url = new URL(request.url);
  // Public by design (a first name the inviter shares with a link), so any page may read it; no credentials ride along.
  const cors: Record<string, string> = { "access-control-allow-origin": "*" };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...cors },
  });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET" } });
  if (request.method !== "GET") return answer(404, { error: { code: "not_found", message: "Not found." } });
  const now = Date.now();
  if (!await checkDeviceRateLimit(request, env, now, "invite_lookup", LOOKUPS_PER_MINUTE)) return answer(429, { error: { code: "rate_limited", message: "Too many requests. Try again in a minute." } });
  let raw: string;
  try {
    raw = decodeURIComponent(url.pathname.slice(LOOKUP_PREFIX.length));
  } catch {
    // A malformed `%` sequence is no code: the same answer as an unknown one, not a 500.
    raw = "";
  }
  const entered = parseCloudCode(raw);
  if (entered?.kind === "promo") {
    const promo = await openPromoCode(env, entered.code);
    if (!promo) return answer(404, { error: { code: "not_found", message: "That code isn't valid." } });
    // The amount as a new account's app shows it.
    const credits = Math.round(promo.milli / ((await pricingV3Mode(env)) === "all" ? SHOWN_CREDIT_MILLI : 1000));
    return answer(200, { firstName: null, promo: { ...promo, credits } } satisfies CloudInviteLookup);
  }
  const code = entered?.code ?? null;
  const owner = code ? await env.DB.prepare(INVITE_OWNER_SQL).bind(code).first<{ user_id: string }>() : null;
  if (!owner || await isCloudBlocked(env, owner.user_id)) return answer(404, { error: { code: "not_found", message: "That invite isn't valid." } });
  let cached = firstNames.get(owner.user_id);
  if (!cached || now - cached.at > FIRST_NAME_TTL_MS) {
    const facts = await readClerkUser(env, owner.user_id).catch((error: unknown) => {
      logCloud("cloud.referral.invite_lookup_clerk_failed", { message: error instanceof Error ? error.name : "unknown" });
      return null;
    });
    cached = { at: now, firstName: facts?.firstName ?? null };
    if (firstNames.size > 5_000) firstNames.clear();
    firstNames.set(owner.user_id, cached);
  }
  logCloud("cloud.referral.invite_looked_up", { found: true });
  return answer(200, { firstName: cached.firstName } satisfies CloudInviteLookup);
}
