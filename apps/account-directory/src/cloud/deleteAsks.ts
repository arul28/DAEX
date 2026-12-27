/**
 * The deletes that the minute tick does, because no request is left to do
 * them. Both kinds are a row in `cloud_delete_asks`, and both go through the
 * same delete as a request (`deleteComputerAsAsked`), so through the same gate.
 *
 * - **A person's delete that was cut off.** Cloudflare ends a request's work 30
 *   seconds after its caller left, and a save can take minutes. The tick, which
 *   may run 15, takes its claim over and does what the person asked, once, and
 *   saves the work again. Their "delete without a copy" was for their own
 *   request: the tick never uses it. A delete that ends here with the computer
 *   still there gives everything back, and an email says so (`notDeleted`).
 * - **The computer that a deleted chat had borrowed**
 *   (`releaseBorrowedComputersForChats`). Awake, it is saved and then deleted.
 *   Asleep, it goes only with the save it rests with, and never wakes for it.
 *   One that can't be saved stays listed and is tried again.
 */
import { RELEASED_RETRY_MS, dropAskStatements } from "./deleteAskRows";
import { readInstance } from "./deleteSave";
import { sendCloudEmail } from "./email";
import { deleteClaimCutoff } from "./jobs";
import { CloudProviderError, type CloudProvider } from "./provider";
import { deleteComputerAsAsked } from "./routes";
import { chatDeletedNow } from "./runnerComputers";
import { logCloud, ownedComputer, parseJsonColumn, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/** Deletes one minute's tick does. */
const ASKS_PER_TICK = 5;

type AskRow = { instance_id: string; user_id: string; asked_at: number | null; without_copy: number; body_json: string | null; chat_id: string | null };

/** One delete that is this tick's to do. */
type MayRun = { at: number; body: Record<string, unknown>; how: Parameters<typeof deleteComputerAsAsked>[5] };

/** The chat that is deleted still has it borrowed. */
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
      const computer = await ownedComputer(env, row.user_id, instanceId);
      const mayRun = !computer ? null : row.asked_at != null ? await takeOver(env, provider, row, row.asked_at) : await releasedDelete(env, row, now);
      if (!computer || !mayRun) return 0;
      const person = row.asked_at != null;
      if (mayRun === "ended") {
        await notDeleted(env, provider, computer);
        return 0;
      }
      const response = await deleteComputerAsAsked(env, computer, provider, mayRun.body, { now: mayRun.at, waitUntil: undefined }, mayRun.how).catch(async (error: unknown) => {
        if (person) await notDeleted(env, provider, computer);
        throw error;
      });
      if (person && !response.ok) await notDeleted(env, provider, computer);
      return response.ok ? 1 : 0;
    } catch (error) {
      reportCloudFailure("cloud.delete_ask_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
      return 0;
    }
  }));
  return ended.reduce((sum, one) => sum + one, 0);
}

/** The person left believing that it goes, so it says that it stays, on whichever app they use. */
async function notDeleted(env: CloudEnv, provider: CloudProvider, computer: ComputerRow): Promise<void> {
  // Gone after all, with only its row left to close.
  if (await readInstance(provider, computer.instance_id) == null) return;
  const name = computer.lane_name?.trim() || computer.name?.trim() || "your computer";
  logCloud("cloud.delete_not_finished", { instanceId: computer.instance_id });
  await sendCloudEmail(env, {
    userId: computer.user_id,
    subject: `${name} was not deleted`,
    text: `DAEX couldn't finish deleting ${name} in DAEX Cloud, so nothing was deleted. Its work and its chats are still there. If you still want it gone, delete it again and keep DAEX open until it's done.`,
    kind: "delete_not_finished",
    failure: { event: "cloud.delete_not_finished_email_failed", meta: { instanceId: computer.instance_id } },
  });
}

/**
 * The claim of the delete at `askedAt` is this tick's from here on, in one write, so what is left of the request can
 * neither delete nor give back. "ended": this tick may not do that delete, and gave everything back.
 */
async function takeOver(env: CloudEnv, provider: CloudProvider, row: AskRow, askedAt: number): Promise<MayRun | "ended" | null> {
  const at = Date.now();
  // Without a copy, only one that is gone already still ends: its row is left to close.
  const mayDo = row.without_copy !== 1 || await readInstance(provider, row.instance_id) == null;
  const [taken] = !mayDo ? [] : await env.DB.batch([
    env.DB.prepare("update cloud_computers set idle_deleting_at = ? where instance_id = ? and idle_deleting_at = ? and idle_deleting_at >= ? and deleted_at is null and mac_delete_after_save_at is null")
      .bind(at, row.instance_id, askedAt, deleteClaimCutoff(at)),
    // No time for a next try: this one is the only one.
    env.DB.prepare("update cloud_delete_asks set asked_at = ?, without_copy = 0, next_at = case when chat_id is not null then ? end where instance_id = ? and asked_at = ? and changes() = 1")
      .bind(at, at + RELEASED_RETRY_MS, row.instance_id, askedAt),
  ]);
  if (taken?.meta.changes !== 1) {
    // Without a copy, or its claim ran out and someone may have used the computer since.
    const [, ...dropped] = await env.DB.batch([
      env.DB.prepare("update cloud_computers set idle_deleting_at = null where instance_id = ? and idle_deleting_at = ?").bind(row.instance_id, askedAt),
      ...dropAskStatements(env, row.instance_id, askedAt),
    ]);
    return dropped.some((drop) => drop.meta.changes > 0) ? "ended" : null;
  }
  logCloud("cloud.delete_taken_over", { instanceId: row.instance_id });
  return { at, body: parseJsonColumn<Record<string, unknown>>(row.body_json, {}, { launchId: row.instance_id, column: "body_json" }), how: { claimed: true } };
}

/** The delete of a computer whose chat is deleted: it takes its own claim, and stops when the chat is back. */
async function releasedDelete(env: CloudEnv, row: AskRow, now: number): Promise<MayRun | null> {
  // Written first, so overlapping ticks try it once.
  const taken = await env.DB.prepare("update cloud_delete_asks set next_at = ? where instance_id = ? and next_at <= ? and asked_at is null").bind(now + RELEASED_RETRY_MS, row.instance_id, now).run();
  if (taken.meta?.changes !== 1) return null;
  const released = async () => await env.DB.prepare(`select 1 from cloud_delete_asks a where a.instance_id = ? and ${RELEASED_SQL}`).bind(row.instance_id).first() != null
    && await chatDeletedNow(env, row.user_id, row.chat_id!);
  if (!await released()) return null;
  return { at: Date.now(), body: { who: "system", reason: "chat_deleted" }, how: { origin: "system", released } };
}
