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
 * `unverifiedLimit`), never from one that comes out of DAEX Cloud: many
 * accounts' computers share those addresses, so counting one would join
 * strangers, and blocking one would cut off all of them.
 */

/** The network the account was last on, noted this recently, isn't written again. */
const REWRITE_AFTER_MS = 60 * 60_000;

/** Never fails the request it is read from. */
export async function noteFreeNetwork(env: GravityEnv, request: Request, account: AccountRow, now: number): Promise<void> {
  if (accountRules(account) !== "free") return;
  try {
    const hash = await clientPrefixHash(env, request);
    if (!hash || await cloudNetworkOf(env, account.user_id, requestNetwork(request), now) !== null) return;
    await env.DB.prepare(`
      insert into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at) values (?, ?, ?)
      on conflict (ip_prefix_hash, user_id) do update set seen_at = excluded.seen_at, counts = 1 where seen_at < ? or counts = 0
        or exists (select 1 from cloud_free_ip_accounts other where other.user_id = excluded.user_id and other.seen_at > cloud_free_ip_accounts.seen_at)
    `).bind(hash, account.user_id, now, now - REWRITE_AFTER_MS).run();
  } catch (error) {
    reportCloudFailure("cloud.free_network_note_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/** The network the account's own devices were last on, for an owner's block; null when none is known. */
export async function lastFreeNetwork(env: CloudDb, userId: string): Promise<string | null> {
  const row = await env.DB.prepare("select ip_prefix_hash from cloud_free_ip_accounts where user_id = ? order by seen_at desc limit 1")
    .bind(userId).first<{ ip_prefix_hash: string }>();
  return row?.ip_prefix_hash ?? null;
}
