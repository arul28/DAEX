import type { CloudEnv } from "./store";

/**
 * The rows of `cloud_session_edits` as the saved lists read them: a session a
 * client deleted while its computer was not awake is in no saved list, though
 * the computer still holds it until it wakes. The edits themselves are in
 * `sessionEdits.ts`.
 */

/**
 * A `where` part that leaves out the deleted sessions of `table`, whichever
 * computer saved them: a lane that moved to a new computer keeps its chat ids,
 * and the old computer's copies list until the new one saves its own.
 */
export function notDeletedSql(table: "cloud_chat_copies" | "cloud_session_copies"): string {
  const id = table === "cloud_chat_copies" ? "chat_id" : "session_id";
  return `not exists (select 1 from cloud_session_edits e where e.user_id = ${table}.user_id and e.session_id = ${table}.${id} and e.deleted_at is not null)`;
}

/** Whether a client deleted this session and its computer has not done it yet. */
export async function sessionDeleted(env: Pick<CloudEnv, "DB">, userId: string, sessionId: string): Promise<boolean> {
  return await env.DB.prepare("select 1 from cloud_session_edits where user_id = ? and session_id = ? and deleted_at is not null limit 1")
    .bind(userId, sessionId).first() != null;
}

/** The stored name of a computer's main checkout (`laneService.ensurePrimaryLane`). */
const MAIN_CHECKOUT_LANE_NAME = "Primary";

/**
 * A DAEX Cloud computer is made for one lane; its main checkout is only the
 * clone that lane came from, and no list shows it. A chat started there before
 * the computer refused it is listed under the computer's lane, so a person
 * finds it and can delete it. The found lane is also written to its row, so a
 * lane's delete and its filters take the chat with the rest.
 */
export async function inComputerLane<T extends { machineKey: string; laneId: string | null; laneName: string | null; laneColor?: string | null }>(
  env: Pick<CloudEnv, "DB">,
  userId: string,
  table: "cloud_chat_copies" | "cloud_session_copies",
  rows: T[],
): Promise<T[]> {
  const stray = rows.filter((row) => row.laneName === MAIN_CHECKOUT_LANE_NAME);
  if (!stray.length) return rows;
  const computers = (await env.DB.prepare(`
    select lower(machine_key) as key, lane_id, lane_name from cloud_computers
    where user_id = ? and lane_id is not null and lower(machine_key) in (select value from json_each(?))
    order by deleted_at is null, created_at
  `).bind(userId, JSON.stringify([...new Set(stray.map((row) => row.machineKey.toLowerCase()))]))
    .all<{ key: string; lane_id: string; lane_name: string | null }>()).results ?? [];
  // A live computer with the key comes last, so it wins over a deleted one.
  const laneOf = new Map(computers.map((computer) => [computer.key, computer] as const));
  const moves = [...new Set(stray.map((row) => row.machineKey))].flatMap((machineKey) => {
    const lane = laneOf.get(machineKey.toLowerCase());
    const laneIds = [...new Set(stray.flatMap((row) => (row.machineKey === machineKey && row.laneId && row.laneId !== lane?.lane_id ? [row.laneId] : [])))];
    if (!lane || !laneIds.length) return [];
    return [env.DB.prepare(`update ${table} set lane_id = ? where user_id = ? and machine_key = ? and lane_id in (select value from json_each(?))`)
      .bind(lane.lane_id, userId, machineKey, JSON.stringify(laneIds))];
  });
  if (moves.length) await env.DB.batch(moves);
  return rows.map((row) => {
    const lane = row.laneName === MAIN_CHECKOUT_LANE_NAME ? laneOf.get(row.machineKey.toLowerCase()) : undefined;
    return lane ? { ...row, laneId: lane.lane_id, laneName: lane.lane_name ?? row.laneName, laneColor: null } : row;
  });
}
