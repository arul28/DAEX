import { cloudNetworkOf } from "./adPrice";
import { GRAVITY_NO_FILL_PAUSE_STREAK } from "./freeModelsMeter";
import type { GravityEnv } from "./gravity";
import { requestNetwork } from "./sponsoredConsent";
import { PAID_RULES_SQL, accountRules, reportCloudFailure, type AccountRow, type CloudDb } from "./store";
import { CROWDED_NETWORK_ACCOUNTS, effectiveClientPrefixHash, isDatacenterAsn, isVpsSlash48Asn } from "./unverifiedBackstop";

/**
 * The networks a Free account's own devices come from (`cloud_free_ip_accounts`):
 * the address, or its IPv6 /64 (or /48 on routed-`/48` budget VPS ASNs), as a keyed hash, kept a week. Two readers:
 * - `freeAccountLimits`: more than three Free accounts on one network in a
 *   week, with GitHub or a card too, share the small daily bar;
 * - `safety.ts` `blockIp`: the network an owner's block may cover, also from a
 *   row copied from before migration 0156 (`counts = 0`), which the first leaves out.
 *
 * Written only from a request a device of the person sends (a chat reported
 * open; a new computer, hosted project, iPhone or automation, through
 * `unverifiedLimit`), never from one of the account's own cloud computers:
 * many accounts' computers share those addresses, so counting one would join
 * strangers. (That is read by network, so an account that has one and uses a
 * VPN in the same network isn't counted there either.) Any other account's
 * request from DAEX Cloud's network counts, but no block covers it
 * (`NETWORK_COUNTS.cloud`): the address may be DAEX Cloud's too, and a block would
 * cut off every computer behind it.
 */

const DAY_MS = 24 * 60 * 60_000;
/** The network the account was last on, noted this recently, isn't written again. */
const REWRITE_AFTER_MS = 60 * 60_000;
/** Consecutive zero-fill ad requests on a pure VPS/datacenter ASN before Free ad-price windows stop counting. */
export const DATACENTER_AD_PRICE_ZERO_FILL = 5;
/** Consecutive zero-fill ad requests on a crowded Free network (>3 Free accounts in 7d) before Free ad-price windows stop counting. */
export const CROWDED_AD_PRICE_ZERO_FILL = 10;
/** Consecutive zero-fill ad requests on any Free network before Free ad-price windows stop counting. */
export const SUSTAINED_AD_PRICE_ZERO_FILL = GRAVITY_NO_FILL_PAUSE_STREAK;

/**
 * What a row's network counts for (`counts`). Every one but `copied` (0, from before migration 0156) makes a network
 * crowded (`unverifiedBackstop.ts`), and an owner's block covers every one but `cloud`, DAEX Cloud's.
 */
export const NETWORK_COUNTS = { copied: 0, device: 1, cloud: 2 } as const;

/** Never fails the request it is read from. */
export async function noteFreeNetwork(env: GravityEnv, request: Request, account: AccountRow, now: number): Promise<void> {
  // A deleted account's sign-in token works for up to an hour more; what it used before the deletion is kept already.
  if (account.deleted_at != null || accountRules(account) !== "free") return;
  try {
    const hash = await effectiveClientPrefixHash(env, request, isVpsSlash48Asn(request));
    if (!hash) return;
    const network = await cloudNetworkOf(env, account.user_id, requestNetwork(request), now);
    if (network === "own") return;
    await env.DB.prepare(`
      insert into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at, counts) values (?, ?, ?, ?)
      on conflict (ip_prefix_hash, user_id) do update set seen_at = excluded.seen_at, counts = excluded.counts where seen_at < ? or counts <> excluded.counts
        or exists (select 1 from cloud_free_ip_accounts other where other.user_id = excluded.user_id and other.seen_at > cloud_free_ip_accounts.seen_at)
    `).bind(hash, account.user_id, now, network === "cloud" ? NETWORK_COUNTS.cloud : NETWORK_COUNTS.device, now - REWRITE_AFTER_MS).run();
  } catch (error) {
    reportCloudFailure("cloud.free_network_note_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/** The network the account's own devices were last on, for an owner's block; null when none is known, or only DAEX Cloud's. `gone`: its key once deleted. */
export async function lastFreeNetwork(env: CloudDb, userId: string, gone: string): Promise<string | null> {
  const row = await env.DB.prepare("select ip_prefix_hash from cloud_free_ip_accounts where user_id in (?, ?) and counts <> ? order by seen_at desc limit 1")
    .bind(userId, gone, NETWORK_COUNTS.cloud).first<{ ip_prefix_hash: string }>();
  return row?.ip_prefix_hash ?? null;
}

export type AdPriceZeroFillReason = "datacenter_zero_fill" | "crowded_zero_fill" | "sustained_zero_fill";

const AD_PRICE_ZERO_FILL_SCAN_LIMIT = SUSTAINED_AD_PRICE_ZERO_FILL + 10;
const NO_FILL_TURN_REASONS = new Set(["no_fill", "no_fill_send", "no_fill_send_deferred"]);

function isLiveFilledAdJson(adJson: string | null, userId: string): boolean {
  if (!adJson) return false;
  try {
    const parsed = JSON.parse(adJson) as { test?: unknown };
    return parsed?.test !== true;
  } catch (error) {
    reportCloudFailure("cloud.ad_price.zero_fill_ad_json_unreadable", { userId, message: error instanceof Error ? error.message : "unknown" });
    return true;
  }
}

/**
 * Whether a Free account's ad-price proofs (`0 credits/hr` Small Linux / discounted compute)
 * should be refused due to sustained zero Gravity ad fill over the last 24h:
 * - Pure VPS/datacenter ASN (`isDatacenterAsn`, e.g. Linode/DigitalOcean/Hetzner/OVH): refused at >= 5
 *   consecutive zero-fill turns (even for GitHub-verified Free accounts).
 * - Crowded Free network (> `CROWDED_NETWORK_ACCOUNTS` = 3 Free accounts on the same IP prefix in 7d):
 *   refused at >= 10 consecutive zero-fill turns.
 * - Any Free network: refused at >= 25 consecutive zero-fill turns.
 * Derived strictly from 24h qualifying `cloud_sponsored_turns` (excluding neutral `#end:` markers,
 * `limit` refusals, partner failures, and `test: true` cards before limiting) so any real live Gravity
 * ad fill recovers immediately, LLM call writes never re-trigger refusal, and old streaks naturally
 * expire after 24h (preventing permanent wake deadlock on sleeping Free Small computers).
 * Paid plans are never refused. Fails open on transient DB errors so a blip never breaks legit users.
 */
export async function adPriceZeroFillReason(
  env: GravityEnv,
  request: Request,
  account: AccountRow,
  now: number,
): Promise<AdPriceZeroFillReason | null> {
  if (accountRules(account) !== "free") return null;
  try {
    const datacenter = isDatacenterAsn(request);
    const ipHash = await effectiveClientPrefixHash(env, request, isVpsSlash48Asn(request));
    const dayAgo = now - DAY_MS;
    const weekAgo = now - 7 * DAY_MS;
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(`
        select ad_json, reason
        from cloud_sponsored_turns
        where user_id = ?1 and created_at >= ?2
          and (
            (ad_json is not null and (not json_valid(ad_json) or coalesce(json_extract(ad_json, '$.test'), 0) <> 1))
            or (ad_json is null and reason in ('no_fill', 'no_fill_send', 'no_fill_send_deferred'))
          )
        order by created_at desc
        limit ?3
      `).bind(account.user_id, dayAgo, AD_PRICE_ZERO_FILL_SCAN_LIMIT),
    ];
    if (ipHash) {
      statements.push(
        env.DB.prepare(`
          select count(*) as crowded_accounts
          from cloud_free_ip_accounts
          where ip_prefix_hash = ?1 and seen_at >= ?2 and counts <> ?3
        `).bind(ipHash, weekAgo, NETWORK_COUNTS.copied),
      );
    }
    const [turnsBatch, crowdedBatch] = await env.DB.batch(statements);
    const turns = (turnsBatch?.results ?? []) as Array<{ ad_json: string | null; reason: string | null }>;
    let consecutiveNoFills = 0;
    for (const turn of turns) {
      if (isLiveFilledAdJson(turn.ad_json, account.user_id)) break;
      if (turn.ad_json == null && turn.reason != null && NO_FILL_TURN_REASONS.has(turn.reason)) {
        consecutiveNoFills += 1;
      }
    }
    const crowdedAccounts = Number(((crowdedBatch?.results?.[0] as { crowded_accounts?: number } | undefined)?.crowded_accounts) ?? 0);
    if (datacenter && consecutiveNoFills >= DATACENTER_AD_PRICE_ZERO_FILL) return "datacenter_zero_fill";
    if (crowdedAccounts > CROWDED_NETWORK_ACCOUNTS && consecutiveNoFills >= CROWDED_AD_PRICE_ZERO_FILL) return "crowded_zero_fill";
    if (consecutiveNoFills >= SUSTAINED_AD_PRICE_ZERO_FILL) return "sustained_zero_fill";
    return null;
  } catch (error) {
    reportCloudFailure("cloud.ad_price.zero_fill_check_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

/**
 * Whether a Free account's recorded device network (`cloud_free_ip_accounts`, excluding DAEX Cloud's
 * own network `counts = NETWORK_COUNTS.cloud`) matches an active 7-day explicit owner IP block
 * (`cloud_blocks.ip_prefix_hash`, excluding automatic `blocked_email_domain%` soft-holds).
 * Used on server-side timed/event wakes where there is no incoming HTTP `Request`. Never blocks paid accounts.
 */
export async function isFreeAccountNetworkBlocked(env: CloudDb, userId: string, now = Date.now()): Promise<boolean> {
  const since = now - 7 * DAY_MS;
  const row = await env.DB.prepare(`
    select 1 as one
    from cloud_accounts a
    join cloud_free_ip_accounts f on f.user_id = a.user_id
    join cloud_blocks b on b.ip_prefix_hash = f.ip_prefix_hash
    where a.user_id = ?1
      and not (${PAID_RULES_SQL})
      and f.seen_at >= ?2
      and f.counts <> ?3
      and b.reason not like 'blocked_email_domain%'
      and b.created_at > ?2
    limit 1
  `).bind(userId, since, NETWORK_COUNTS.cloud).first<{ one: number }>();
  return row != null;
}
