import { cloudNetworkOf } from "./adPrice";
import type { GravityEnv } from "./gravity";
import { requestNetwork } from "./sponsoredConsent";
import { accountRules, reportCloudFailure, type AccountRow, type CloudDb } from "./store";
import { clientPrefixHash } from "./unverifiedBackstop";

/**
 * The networks a Free account's own devices come from (`cloud_free_ip_accounts`):
 * the address, or its IPv6 /64, as a keyed hash, kept a week. Two readers:
 * - `freeAccountLimits`: more than three Free accounts on one network in a
 *   week, with GitHub or a card too, share the small daily bar;
 * - `safety.ts` `blockIp`: the network an owner's block may cover, also from a
 *   row copied from before migration 0156 (`counts = 0`), which the first leaves out.
 *
 * Written only from a request a device of the person sends (a chat reported
 * open; a new computer, hosted project, iPhone or automation, through
 * `unverifiedLimit`), never from one of the account's own cloud computers:
 * many accounts' computers share those addresses, so counting one would join
 * strangers. A request from elsewhere in DAEX Cloud's network (a VPN or a
 * server there) counts like any other, but no block covers it
 * (`CLOUD_NETWORK`): the address may be DAEX Cloud's too, and a block would
 * cut off every computer behind it.
 */

/** The network the account was last on, noted this recently, isn't written again. */
const REWRITE_AFTER_MS = 60 * 60_000;

/** `counts` of a row from DAEX Cloud's network: it counts toward a crowded network (as 1 does), and an owner's block never covers it. */
const CLOUD_NETWORK = 2;

/** Never fails the request it is read from. */
export async function noteFreeNetwork(env: GravityEnv, request: Request, account: AccountRow, now: number): Promise<void> {
  if (accountRules(account) !== "free") return;
  try {
    const hash = await clientPrefixHash(env, request);
    if (!hash) return;
    const network = await cloudNetworkOf(env, account.user_id, requestNetwork(request), now);
    if (network === "own") return;
    await env.DB.prepare(`
      insert into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at, counts) values (?, ?, ?, ?)
      on conflict (ip_prefix_hash, user_id) do update set seen_at = excluded.seen_at, counts = excluded.counts where seen_at < ? or counts <> excluded.counts
        or exists (select 1 from cloud_free_ip_accounts other where other.user_id = excluded.user_id and other.seen_at > cloud_free_ip_accounts.seen_at)
    `).bind(hash, account.user_id, now, network === "cloud" ? CLOUD_NETWORK : 1, now - REWRITE_AFTER_MS).run();
  } catch (error) {
    reportCloudFailure("cloud.free_network_note_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/** The network the account's own devices were last on, for an owner's block; null when none is known, or only DAEX Cloud's. */
export async function lastFreeNetwork(env: CloudDb, userId: string): Promise<string | null> {
  const row = await env.DB.prepare("select ip_prefix_hash from cloud_free_ip_accounts where user_id = ? and counts < ? order by seen_at desc limit 1")
    .bind(userId, CLOUD_NETWORK).first<{ ip_prefix_hash: string }>();
  return row?.ip_prefix_hash ?? null;
}
