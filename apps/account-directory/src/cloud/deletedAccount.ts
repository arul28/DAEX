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
 * SQL that is true when the deletion of the account `?1` is on record: the list of deletions has it for a day, and its
 * `cloud_accounts` row for good. Never true for a live account, and enough for a sign-in token, which works for up to an
 * hour more, and for a webhook up to a day late.
 */
export const DELETION_RECORDED_SQL = `(exists (select 1 from account_erasures where user_id = ?1)
  or exists (select 1 from cloud_accounts where user_id = ?1 and deleted_at is not null))`;

/** Whether the account's deletion is on record (`DELETION_RECORDED_SQL`): what refuses the sign-in token it left. */
export async function deletionRecorded(env: { DB: D1Database }, userId: string): Promise<boolean> {
  return await env.DB.prepare(`select 1 as one where ${DELETION_RECORDED_SQL}`).bind(userId).first() != null;
}

/**
 * The key to write under for an account that is deleted already (an alert, an owner's block), else null. One that never had
 * a `cloud_accounts` row is known, once the list forgot it, by a sign-up or a block under its key. A live account without
 * that row can have such a block too (`blockAccount` while Clerk is down), so this only names a row: it refuses nobody
 * (`deletionRecorded` does) and marks nothing deleted.
 */
export async function deletedKeyOf(env: { DB: D1Database }, userId: string): Promise<string | null> {
  const gone = await deletedAccountKey(userId);
  if (gone === userId) return gone;
  const row = await env.DB.prepare(`select 1 as one where ${DELETION_RECORDED_SQL}
    or (not exists (select 1 from cloud_accounts where user_id = ?1)
      and (exists (select 1 from cloud_signup_ips where user_id = ?2) or exists (select 1 from cloud_blocks where user_id = ?2)))`).bind(userId, gone).first<{ one: number }>();
  return row ? gone : null;
}
