/**
 * The rows of `cloud_delete_asks`: what was asked of a computer's delete. The
 * gate (`deleteGate.ts`) writes a person's ask in the write that takes the
 * claim, and removes it when the computer stays; the close of the computer
 * removes it too. `deleteAsks.ts` finishes the ones that nobody works on.
 */
import type { CloudEnv, ComputerRow } from "./store";

/**
 * What the person asked. `body`: the request, for the minute tick to do again
 * when this one is cut off. Null: a delete that ends by itself.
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

/** The computer stays: the ask of the delete at `at` goes. One whose chat is deleted waits for its next try, as before that delete. */
export const dropAskStatements = (env: Pick<CloudEnv, "DB">, instanceId: string, at: number): D1PreparedStatement[] => [
  env.DB.prepare("delete from cloud_delete_asks where instance_id = ? and asked_at = ? and chat_id is null").bind(instanceId, at),
  env.DB.prepare("update cloud_delete_asks set asked_at = null, who = null, without_copy = 0, body_json = null, next_at = ? where instance_id = ? and asked_at = ?")
    .bind(at + RELEASED_RETRY_MS, instanceId, at),
];
