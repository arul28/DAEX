import { cloudNetworkOf } from "./adPrice";
import type { GravityEnv } from "./gravity";
import { requestNetwork } from "./sponsoredConsent";
import { accountRules, reportCloudFailure, type AccountRow, type CloudDb } from "./store";
import { effectiveClientPrefixHash, isVpsSlash48Asn } from "./unverifiedBackstop";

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

/** The network the account was last on, noted this recently, isn't written again. */
const REWRITE_AFTER_MS = 60 * 60_000;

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
