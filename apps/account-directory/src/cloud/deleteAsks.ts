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
 *   still there gives everything back, and an email says so (`notDeleted`). The
 *   row stays until that email is out, and counts the tries: one delete, then
 *   the email only.
 * - **The computer that a deleted chat had borrowed**
 *   (`releaseBorrowedComputersForChats`). Awake, it is saved and then deleted.
 *   Asleep, it goes only with the save it rests with, and never wakes for it.
 *   One that can't be saved stays listed and is tried again.
 * - **A lane's shared runner** (`releaseLaneRunnerComputers`), scoped by
 *   `cloud_chat_runners.lane_id` and recorded with `cloud_delete_asks.lane_id`.
 *   The same save and approval gate applies; old chat cleanup never matches or
 *   deletes it, and restoring the lane removes the pending ask
 *   (`cancelLaneRunnerCleanup` in `laneArchive.ts`).
 */
import { laneRunnerReleaseStatements } from "./laneRunnerStatements";
import { RELEASED_RETRY_MS, dropAskStatements } from "./deleteAskRows";
import { readInstance } from "./deleteSave";
import { OPEN_CLOUD_SETTINGS_URL, sendCloudEmail } from "./email";
import { deleteClaimCutoff } from "./jobs";
import { CloudProviderError, type CloudProvider } from "./provider";
import { deleteComputerAsAsked } from "./routes";
import { chatDeletedNow } from "./runnerComputers";
import { logCloud, ownedComputer, parseJsonColumn, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/** Deletes one minute's tick does. */
const ASKS_PER_TICK = 5;
/** After so many tries, `RELEASED_RETRY_MS` apart, an email that nobody takes is given up. */
const MAX_TRIES = 5;
const LANE_ID = /^[A-Za-z0-9._:-]{1,160}$/;

type AskRow = { instance_id: string; user_id: string; asked_at: number | null; without_copy: number; body_json: string | null; chat_id: string | null; lane_id: string | null; next_at: number };

/** One delete that is this tick's to do. `how` null: it may not, and only says that the computer stays. */
type MayRun = { at: number; body: Record<string, unknown>; how: Parameters<typeof deleteComputerAsAsked>[5] | null };

/**
 * The chat that is deleted still has a legacy chat-owned runner there. A shared lane runner
 * (`cloud_chat_runners.lane_id` non-empty) is never matched, even if the old chat id is its actor.
 */
const CHAT_RELEASED_SQL = `(coalesce(a.lane_id, '') = '' and a.chat_id is not null and exists (
  select 1 from cloud_chat_runners r where r.instance_id = a.instance_id and r.user_id = a.user_id
    and r.chat_id = a.chat_id and coalesce(r.lane_id, '') = ''
))`;
/** The lane is deleted and its shared runner is still owned by that lane. */
const LANE_RELEASED_SQL = `(coalesce(a.lane_id, '') <> '' and a.chat_id is null and exists (
  select 1 from cloud_chat_runners r where r.instance_id = a.instance_id and r.user_id = a.user_id
    and r.lane_id = a.lane_id and coalesce(r.lane_id, '') <> ''
))`;

export async function runDeleteAsks(env: CloudEnv, provider: CloudProvider, now: number): Promise<number> {
  // A row outlives its computer when the provider lost it.
  await env.DB.prepare("delete from cloud_delete_asks where next_at <= ? and not exists (select 1 from cloud_computers c where c.instance_id = cloud_delete_asks.instance_id and c.deleted_at is null)").bind(now).run();
  const due = (await env.DB.prepare(`
    select a.instance_id, a.user_id, a.asked_at, a.without_copy, a.body_json, a.chat_id, a.lane_id, a.next_at from cloud_delete_asks a join cloud_computers c on c.instance_id = a.instance_id
    where a.next_at <= ? and c.deleted_at is null and c.mac_delete_after_save_at is null
      and (a.asked_at is not null or ${CHAT_RELEASED_SQL} or ${LANE_RELEASED_SQL})
    order by a.next_at limit ?
  `).bind(now, ASKS_PER_TICK).all<AskRow>()).results ?? [];
  const ended = await Promise.all(due.map(async (row): Promise<number> => {
    const instanceId = row.instance_id;
    try {
      const computer = await ownedComputer(env, row.user_id, instanceId);
      const body = parseJsonColumn<Record<string, unknown>>(row.body_json, {}, { launchId: instanceId, column: "body_json" });
      const tries = (Number(body.tries) || 0) + 1;
      const laneId = typeof row.lane_id === "string" && row.lane_id !== "" ? row.lane_id : null;
      const mayRun = !computer ? null
        : row.asked_at != null ? await takeOver(env, provider, row, row.asked_at, body, tries)
        : laneId ? await releasedLaneDelete(env, row, laneId, now)
        : await releasedDelete(env, row, now);
      if (!computer || !mayRun) return 0;
      let gone = false;
      try {
        gone = mayRun.how != null && (await deleteComputerAsAsked(env, computer, provider, mayRun.body, { now: mayRun.at, waitUntil: undefined }, mayRun.how)).ok;
      } finally {
        if (!gone && row.asked_at != null) await notDeleted(env, provider, computer, mayRun.at, tries);
      }
      return gone ? 1 : 0;
    } catch (error) {
      reportCloudFailure("cloud.delete_ask_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
      return 0;
    }
  }));
  return ended.reduce((sum, one) => sum + one, 0);
}

/** The person left believing that it goes, so it says that it stays, on whichever app they use. One key for one ask, so they hear it once. */
async function notDeleted(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, at: number, tries: number): Promise<void> {
  // Gone after all, with only its row left to close: that takes the ask along, matched by its claim.
  if (await readInstance(provider, computer.instance_id) == null) return;
  // There for sure, so the claim is given back, whatever the delete ended with. Without its ask it is no failure: the
  // delete is owed (`oweDelete`, a Mac's save), and a later step of it threw.
  const [ask] = await env.DB.batch([
    env.DB.prepare("select 1 from cloud_delete_asks where instance_id = ? and asked_at = ?").bind(computer.instance_id, at),
    env.DB.prepare("update cloud_computers set idle_deleting_at = null where instance_id = ? and idle_deleting_at = ? and mac_delete_after_save_at is null").bind(computer.instance_id, at),
  ]);
  if (!ask?.results?.length) return;
  const name = computer.lane_name?.trim() || computer.name?.trim() || "your computer";
  logCloud("cloud.delete_not_finished", { instanceId: computer.instance_id });
  const sent = await sendCloudEmail(env, {
    userId: computer.user_id,
    badge: { label: "ACTION NEEDED", tone: "amber" },
    subject: `${name} was not deleted`,
    rows: [
      { title: "Computer", detail: name },
      { title: "Status", detail: "Still present — work & chats intact" },
    ],
    text: `DAEX couldn't finish deleting ${name} in DAEX Cloud, so nothing was deleted. Its work and its chats are still there. If you still want it gone, delete it again and keep DAEX open until it's done.`,
    action: { label: "Open DAEX Cloud", url: OPEN_CLOUD_SETTINGS_URL },
    kind: "delete_not_finished",
    idempotencyKey: `delete-not-finished/${computer.instance_id}/${at}`,
    failure: { event: "cloud.delete_not_finished_email_failed", meta: { instanceId: computer.instance_id } },
  });
  if (sent !== "failed" || tries >= MAX_TRIES) await env.DB.batch(dropAskStatements(env, computer.instance_id, at, true));
}

/**
 * The claim of the delete at `askedAt` is this tick's from here on, in one write, so what is left of the request can
 * neither delete nor give back. One it may not do ends here, with everything given back. Null: another tick has it.
 */
async function takeOver(env: CloudEnv, provider: CloudProvider, row: AskRow, askedAt: number, body: Record<string, unknown>, tries: number): Promise<MayRun | null> {
  const at = Date.now();
  const postpone = (delay: number) => env.DB.prepare("update cloud_delete_asks set next_at = ? where instance_id = ? and asked_at = ? and next_at = ?")
    .bind(Math.max(Date.now(), row.next_at) + delay, row.instance_id, askedAt, row.next_at).run();
  // Give later asks a turn without spending a try. The ten-minute handover leaves ten minutes on the claim.
  const gone = await readInstance(provider, row.instance_id).catch(async (error: unknown) => {
    await postpone(2 * 60_000);
    throw error;
  }) == null;
  // Once only. Without a copy, only one that is gone already still ends: its row is left to close.
  const mayDo = tries === 1 && (row.without_copy !== 1 || gone);
  const tried = "without_copy = 0, body_json = json_set(body_json, '$.tries', ?), next_at = ?";
  const [taken] = !mayDo ? [] : await env.DB.batch([
    env.DB.prepare("update cloud_computers set idle_deleting_at = ? where instance_id = ? and idle_deleting_at = ? and idle_deleting_at >= ? and deleted_at is null and mac_delete_after_save_at is null")
      .bind(at, row.instance_id, askedAt, deleteClaimCutoff(at)),
    env.DB.prepare(`update cloud_delete_asks set asked_at = ?, ${tried} where instance_id = ? and asked_at = ? and changes() = 1`)
      .bind(at, tries, at + RELEASED_RETRY_MS, row.instance_id, askedAt),
  ]);
  if (taken?.meta.changes !== 1 && gone) {
    // That delete did it and died. Its claim stays, however old: by it the close (`confirmGone`) finds this ask, and what is left to do.
    await postpone(RELEASED_RETRY_MS);
    return null;
  }
  if (taken?.meta.changes !== 1) {
    // Without a copy, or its claim ran out and someone may have used the computer since, or only the email is left.
    const [, ended] = await env.DB.batch([
      env.DB.prepare("update cloud_computers set idle_deleting_at = null where instance_id = ? and idle_deleting_at = ?").bind(row.instance_id, askedAt),
      env.DB.prepare(`update cloud_delete_asks set ${tried} where instance_id = ? and asked_at = ? and next_at = ?`).bind(tries, at + RELEASED_RETRY_MS, row.instance_id, askedAt, row.next_at),
    ]);
    return ended?.meta.changes === 1 ? { at: askedAt, body, how: null } : null;
  }
  logCloud("cloud.delete_taken_over", { instanceId: row.instance_id });
  return { at, body, how: { claimed: true } };
}

/** The delete of a computer whose chat is deleted (legacy chat-owned only): it takes its own claim, and stops when the chat is back. */
async function releasedDelete(env: CloudEnv, row: AskRow, now: number): Promise<MayRun | null> {
  // Written first, so overlapping ticks try it once.
  const taken = await env.DB.prepare("update cloud_delete_asks set next_at = ? where instance_id = ? and next_at <= ? and asked_at is null and chat_id = ? and coalesce(lane_id, '') = ''")
    .bind(now + RELEASED_RETRY_MS, row.instance_id, now, row.chat_id).run();
  if (taken.meta?.changes !== 1) return null;
  const released = async () => await env.DB.prepare(`select 1 from cloud_delete_asks a where a.instance_id = ? and a.chat_id = ? and ${CHAT_RELEASED_SQL}`).bind(row.instance_id, row.chat_id).first() != null
    && await chatDeletedNow(env, row.user_id, row.chat_id!);
  if (!await released()) return null;
  return { at: Date.now(), body: { who: "system", reason: "chat_deleted" }, how: { origin: "system", released } };
}

/** The delete of a shared lane runner: it takes its own claim, and stops when the lane is restored (ask row gone) or no longer owns it. */
async function releasedLaneDelete(env: CloudEnv, row: AskRow, laneId: string, now: number): Promise<MayRun | null> {
  // Written first, so overlapping ticks try it once.
  const taken = await env.DB.prepare("update cloud_delete_asks set next_at = ? where instance_id = ? and next_at <= ? and asked_at is null and lane_id = ? and chat_id is null")
    .bind(now + RELEASED_RETRY_MS, row.instance_id, now, laneId).run();
  if (taken.meta?.changes !== 1) return null;
  const released = async () => await env.DB.prepare(`select 1 from cloud_delete_asks a where a.instance_id = ? and a.lane_id = ? and a.asked_at is null and a.chat_id is null and ${LANE_RELEASED_SQL}`)
    .bind(row.instance_id, laneId).first() != null;
  if (!await released()) return null;
  return { at: Date.now(), body: { who: "system", reason: "lane_deleted" }, how: { origin: "system", released } };
}

/** Cancel starts, clear archive marks and queue saves in one transaction. */
export async function releaseLaneRunnerComputers(env: CloudEnv, userId: string, laneId: string, now: number): Promise<{ cancelledLaunches: number; asked: number }> {
  if (!LANE_ID.test(laneId)) return { cancelledLaunches: 0, asked: 0 };
  const [cancelled, , stored] = await env.DB.batch(laneRunnerReleaseStatements(env, userId, laneId, now, "local"));
  return { cancelledLaunches: cancelled?.meta?.changes ?? 0, asked: stored?.meta?.changes ?? 0 };
}
