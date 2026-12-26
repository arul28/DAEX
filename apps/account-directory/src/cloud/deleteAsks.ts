/**
 * The deletes that the minute tick does, because no request is left to do
 * them. Both kinds are a row in `cloud_delete_asks`, and both go through the
 * same delete as a request (`deleteComputerAsAsked`), so through the same gate.
 *
 * - **A person's delete that was cut off.** Cloudflare ends a request's work 30
 *   seconds after its caller left, and a save can take minutes. The tick, which
 *   may run 15, takes its claim over and does what the person asked, once. When
 *   the work can't be saved, the gate gives everything back and the row goes:
 *   the computer is there as before.
 * - **The computer that a deleted chat had borrowed**
 *   (`releaseBorrowedComputersForChats`). Awake, it is saved and then deleted.
 *   Asleep, it goes only with the save it rests with, and never wakes for it.
 *   One that can't be saved stays listed and is tried again.
 */
import { RELEASED_RETRY_MS, dropAskStatements } from "./deleteAskRows";
import { deleteClaimCutoff } from "./jobs";
import { CloudProviderError, type CloudProvider } from "./provider";
import { deleteComputerAsAsked } from "./routes";
import { logCloud, ownedComputer, parseJsonColumn, reportCloudFailure, type CloudEnv } from "./store";

/** Deletes one minute's tick does. */
const ASKS_PER_TICK = 5;

type AskRow = { instance_id: string; user_id: string; asked_at: number | null; without_copy: number; body_json: string | null; chat_id: string | null };

/** One delete that is this tick's to do. */
type MayRun = { at: number; body: Record<string, unknown>; how: Parameters<typeof deleteComputerAsAsked>[5] };

/** The chat that had it borrowed is deleted, and still has it. */
const RELEASED_SQL = "exists (select 1 from cloud_chat_runners r where r.instance_id = a.instance_id and r.chat_id = a.chat_id)";

export async function runDeleteAsks(env: CloudEnv, provider: CloudProvider, now: number): Promise<number> {
  // A row outlives its computer when the provider lost it.
  await env.DB.prepare("delete from cloud_delete_asks where next_at <= ? and not exists (select 1 from cloud_computers c where c.instance_id = cloud_delete_asks.instance_id and c.deleted_at is null)").bind(now).run();
  const due = (await env.DB.prepare(`
    select a.instance_id, a.user_id, a.asked_at, a.without_copy, a.body_json, a.chat_id from cloud_delete_asks a join cloud_computers c on c.instance_id = a.instance_id
    where a.next_at <= ? and c.deleted_at is null and c.mac_delete_after_save_at is null and (a.asked_at is not null or ${RELEASED_SQL})
    order by a.next_at limit ?
  `).bind(now, ASKS_PER_TICK).all<AskRow>()).results ?? [];
  const ended = await Promise.all(due.map(async (row): Promise<number> => {
    const instanceId = row.instance_id;
    try {
      const mayRun = row.asked_at != null ? await takeOver(env, row, row.asked_at) : await releasedDelete(env, row, now);
      const computer = mayRun && await ownedComputer(env, row.user_id, instanceId);
      if (!mayRun || !computer) return 0;
      const response = await deleteComputerAsAsked(env, computer, provider, mayRun.body, { now: mayRun.at, waitUntil: undefined }, mayRun.how);
      return response.ok ? 1 : 0;
    } catch (error) {
      reportCloudFailure("cloud.delete_ask_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
      return 0;
    }
  }));
  return ended.reduce((sum, one) => sum + one, 0);
}

/** The claim of the delete at `askedAt` is this tick's from here on, in one write, so what is left of the request can neither delete nor give back. */
async function takeOver(env: CloudEnv, row: AskRow, askedAt: number): Promise<MayRun | null> {
  const at = Date.now();
  const [taken] = await env.DB.batch([
    env.DB.prepare("update cloud_computers set idle_deleting_at = ? where instance_id = ? and idle_deleting_at = ? and idle_deleting_at >= ? and deleted_at is null and mac_delete_after_save_at is null")
      .bind(at, row.instance_id, askedAt, deleteClaimCutoff(at)),
    // No time for a next try: this one is the only one.
    env.DB.prepare("update cloud_delete_asks set asked_at = ?, next_at = case when chat_id is not null then ? end where instance_id = ? and asked_at = ? and changes() = 1")
      .bind(at, at + RELEASED_RETRY_MS, row.instance_id, askedAt),
  ]);
  if (taken?.meta.changes !== 1) {
    // Its claim ran out, or another delete has the computer: someone may have used it since.
    await env.DB.batch(dropAskStatements(env, row.instance_id, askedAt));
    return null;
  }
  logCloud("cloud.delete_taken_over", { instanceId: row.instance_id });
  const body = parseJsonColumn<Record<string, unknown>>(row.body_json, {}, { launchId: row.instance_id, column: "body_json" });
  return { at, body: { ...body, withoutCopy: row.without_copy === 1 }, how: { claimed: true } };
}

/** The delete of a computer whose chat is deleted: it takes its own claim, and stops when the chat is back. */
async function releasedDelete(env: CloudEnv, row: AskRow, now: number): Promise<MayRun | null> {
  // Written first, so overlapping ticks try it once.
  const taken = await env.DB.prepare("update cloud_delete_asks set next_at = ? where instance_id = ? and next_at <= ? and asked_at is null").bind(now + RELEASED_RETRY_MS, row.instance_id, now).run();
  if (taken.meta?.changes !== 1) return null;
  const released = async () => await env.DB.prepare(`select 1 from cloud_delete_asks a where a.instance_id = ? and ${RELEASED_SQL}`).bind(row.instance_id).first() != null;
  return { at: Date.now(), body: { who: "system", reason: "chat_deleted" }, how: { origin: "system", released } };
}
