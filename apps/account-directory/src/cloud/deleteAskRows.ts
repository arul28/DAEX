/**
 * The rows of `cloud_delete_asks`: what was asked of a computer's delete. The
 * gate (`deleteGate.ts`) writes a person's ask in the write that takes the
 * claim, and removes it when the computer stays; the close of the computer
 * removes it too. `deleteAsks.ts` finishes the ones that nobody works on.
 */
import type { CloudEnv, ComputerRow } from "./store";

/**
 * What the person asked. `body`: the request, for the minute tick to do again
 * when this one is cut off, with what runs once the computer is gone (`after`).
 * Null: a delete that ends by itself.
 */
export type DeleteNote = { who: string | null; withoutCopy: boolean; body: Record<string, unknown> | null };

/** So long after its claim nobody works on a delete any more: its save takes at most 7 minutes, and the provider's delete 3. */
const CUT_OFF_MS = 10 * 60_000;
/** Between two tries for a computer whose chat is deleted. */
export const RELEASED_RETRY_MS = 15 * 60_000;

/** The ask of the delete whose claim the statement before this one took: the same batch, and nothing when it took none. */
export const writeAskStatement = (env: Pick<CloudEnv, "DB">, computer: Pick<ComputerRow, "instance_id" | "user_id">, at: number, note: DeleteNote): D1PreparedStatement =>
  env.DB.prepare(`
    insert into cloud_delete_asks (instance_id, user_id, asked_at, who, without_copy, body_json, next_at) select ?, ?, ?, ?, ?, ?, ? where changes() = 1
    on conflict (instance_id) do update set user_id = excluded.user_id, asked_at = excluded.asked_at, who = excluded.who, without_copy = excluded.without_copy, body_json = excluded.body_json, next_at = excluded.next_at
  `).bind(computer.instance_id, computer.user_id, at, note.who, note.withoutCopy ? 1 : 0, note.body && JSON.stringify(note.body), note.body && Date.now() + CUT_OFF_MS);

/**
 * The computer stays: the ask of the delete at `at` goes. One whose chat is deleted waits for its next try, as before
 * that delete. An ask the minute tick took (`tries` in its body) stays until the person was `told`.
 */
export const dropAskStatements = (env: Pick<CloudEnv, "DB">, instanceId: string, at: number, told = false): D1PreparedStatement[] => {
  const which = `where instance_id = ? and asked_at = ?${told ? "" : " and json_extract(body_json, '$.tries') is null"}`;
  return [
    env.DB.prepare(`delete from cloud_delete_asks ${which} and chat_id is null`).bind(instanceId, at),
    env.DB.prepare(`update cloud_delete_asks set asked_at = null, who = null, without_copy = 0, body_json = null, next_at = ? ${which}`).bind(at + RELEASED_RETRY_MS, instanceId, at),
  ];
};

/** The computer goes for sure, now or by the sweep: nothing is left to do or to say. */
export const forgetAskStatement = (env: Pick<CloudEnv, "DB">, instanceId: string): D1PreparedStatement =>
  env.DB.prepare("delete from cloud_delete_asks where instance_id = ?").bind(instanceId);

/** DAEX gave up on a delete that no person waits for: the minute tick tells them, as after one it tried itself. */
export const tellItStaysStatement = (env: Pick<CloudEnv, "DB">, computer: Pick<ComputerRow, "instance_id" | "user_id">, at: number): D1PreparedStatement =>
  env.DB.prepare(`insert or ignore into cloud_delete_asks (instance_id, user_id, asked_at, body_json, next_at) values (?, ?, ?, '{"tries":1}', ?)`).bind(computer.instance_id, computer.user_id, at, at);
