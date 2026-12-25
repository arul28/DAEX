import { sha256Hex } from "../../../worker-common/src/crypto";
import { CLOUD_DELETED_ACCOUNT_PREFIX } from "./contract";

/**
 * What names a deleted account in the rows its deletion keeps
 * (`accountDeletion.ts`), and how to tell that an account is deleted. A module
 * of its own, so that a file which only writes such a row doesn't import the
 * whole deletion.
 */

/** The answer (a 404 `not_found`) to a deleted account's sign-in token that asks for something new. */
export const ACCOUNT_DELETED_MESSAGE = "This DAEX account no longer exists.";

/** Whether `userId` is a deleted account's key already, as an owner alert's block command may name it. */
export const isDeletedAccountKey = (userId: string): boolean => userId.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX);

/** The one-way key that a deleted account's kept rows carry in place of its ID. A key's own key is itself. */
export async function deletedAccountKey(userId: string): Promise<string> {
  return isDeletedAccountKey(userId) ? userId : `${CLOUD_DELETED_ACCOUNT_PREFIX}${await sha256Hex(userId)}`;
}

/**
 * SQL that is true when the account `?1` is deleted; `?2` is its `deletedAccountKey`. The list of deletions knows it for
 * a day and its `cloud_accounts` row for good. One that never had that row is known by a sign-up or a block under its key.
 */
export const ACCOUNT_DELETED_SQL = `(exists (select 1 from account_erasures where user_id = ?1)
  or exists (select 1 from cloud_accounts where user_id = ?1 and deleted_at is not null)
  or (not exists (select 1 from cloud_accounts where user_id = ?1)
    and (exists (select 1 from cloud_signup_ips where user_id = ?2) or exists (select 1 from cloud_blocks where user_id = ?2))))`;

/** The key to write under for an account that is deleted already (a webhook sent again, an owner's block), else null. */
export async function deletedKeyOf(env: { DB: D1Database }, userId: string): Promise<string | null> {
  const gone = await deletedAccountKey(userId);
  if (gone === userId) return gone;
  const row = await env.DB.prepare(`select 1 as one where ${ACCOUNT_DELETED_SQL}`).bind(userId, gone).first<{ one: number }>();
  return row ? gone : null;
}
