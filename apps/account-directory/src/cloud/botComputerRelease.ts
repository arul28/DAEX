/**
 * DAEX Scouts: a deleted scout frees its own DAEX Cloud computer.
 *
 * The server decides, on its minute cron; no app asks, so a delete made on
 * the desktop, the web, the iPhone or an older app frees it the same way.
 * A computer goes only when all of these hold:
 * - it was launched for that scout: its `cloud_bot_computers` link came from
 *   a scout launch (`launched`, the server-written `ade_bot_id`), never a CTO
 *   home computer made before scouts (`ade_cto_home`, a person's general
 *   computer);
 * - the push relay holds the scout's `bots.deleted.<id>` tombstone (written
 *   once, never removed), and no live scout's `bots.home.<id>` names this
 *   computer (`POST /directory/scouts/release-facts`, read-only, directory
 *   provenance);
 * - it rests with every lane's work saved, or it never joined the account
 *   (`CANDIDATES_SQL`), and it is not in a move, an update or a server job.
 *   The delete is the person's own (`deleteComputerAsAsked`, so
 *   billing, backups and the lists close the same way): with `onlyIfRestedAt`
 *   when it rests saved, or under a conditional `idle_deleting_at` claim when
 *   it never joined. A wake or join since refuses it with nothing deleted.
 *
 * An awake computer waits: it is checked again once it rests. Each such
 * scout computer is asked about at most every `CHECK_EVERY_MS`
 * (`release_checked_at`), at most `CHECKS_PER_TICK` a tick in one relay call,
 * and at most `RELEASES_PER_TICK` deletes a tick, each asked about once more
 * right before it. One that never joined and may hold work is no Scout's any
 * more after one try: the person is told, and deletes it in their list. A deleted computer is never
 * read again, so a repeat does nothing. Logged with the delete reason
 * `bot_deleted`.
 */
import { BRAND } from "../../../desktop/src/shared/brand";
import type { RelayEnv } from "./accountVault";
import type { CloudWaitUntil } from "./analytics";
import { purgeDeletedComputerSavedData } from "./computerDeleteAfter";
import { CLOUD_WORK_NOT_SAVED_CODE } from "./contract";
import { tellItStaysStatement } from "./deleteAskRows";
import { computersInJobs, unclaimComputerDelete } from "./jobs";
import { unlinkBotStatement } from "./moves";
import { isRestingStatus } from "./plans";
import { CloudProviderError, type CloudProvider } from "./provider";
import { deleteComputerAsAsked } from "./routes";
import { askScoutFacts, homedOn, scoutFactsRelay, type AccountScoutFacts, type ScoutFactsRelay } from "./scoutFacts";
import { ComputerCloseError, SAVED_DELETE_CLAIM_STALE_MS, logCloud, ownedComputer, reportCloudFailure } from "./store";

/** The delete log reason (`chats.ts` reads it as "other"). */
export const BOT_DELETED_DELETE_REASON = "bot_deleted";
const CHECK_EVERY_MS = 5 * 60_000;
/** One relay call's worth (its route takes 50 accounts). */
const CHECKS_PER_TICK = 50;
const RELEASES_PER_TICK = 4;

type Candidate = { instance_id: string; user_id: string; bot_id: string; machine_key: string | null; device_id: string | null };
type KeptDataCandidate = Candidate & { machine_key: string; lane_id: string | null };

/**
 * A launched scout computer eligible to check for deletion:
 * - any resting computer with a current rest-save (keeps lane safety);
 * - a computer that never joined the account (`machine_key is null`,
 *   `lane_id is null`, `backup_report_state is null`): nothing was made on it,
 *   so it can go in any status.
 *   One that joined can hold work only it has: without a current rest-save it
 *   is kept (`idleCleanup.ts`).
 * Binds: check cutoff, limit.
 */
const CANDIDATES_SQL = `
  select b.instance_id, b.user_id, b.bot_id, c.machine_key, m.device_id from cloud_bot_computers b
  join cloud_computers c on c.instance_id = b.instance_id and c.user_id = b.user_id
  left join machines m on m.user_id = c.user_id and m.machine_key = c.machine_key
  where b.launched = 1 and b.unlinked_at is null and (b.release_checked_at is null or b.release_checked_at < ?)
    and c.deleted_at is null and c.instance_id not like 'pending:%' and c.mac_delete_after_save_at is null
    and (
      (c.status in ('sleeping', 'stopped') and c.backup_rest_at is not null and c.backup_report_state = 'current')
      or (c.machine_key is null and c.lane_id is null and c.backup_report_state is null)
    )
    and c.moving_from is null and coalesce(c.update_state, '') <> 'updating'
    and not exists (select 1 from cloud_computers m where m.moving_from = c.instance_id and m.deleted_at is null)
  order by coalesce(b.release_checked_at, 0), b.instance_id
  limit ?`;

/**
 * A deleted launched scout computer that still holds kept saved data or
 * backups (for example after an earlier `bot_moved`), whose `machine_key` is
 * not shared by a live computer, and not asked about in the last
 * `CHECK_EVERY_MS`. Not while the computer that took its place in a move
 * (`cloud_computer_moves`, however many moves on) is still there: the other
 * scouts that went along live on that one, and their saved chats and waiting
 * messages keep the old computer's key. One that a move left behind
 * (`unlinked_at`) was a computer like any other after it: with a lane backed up
 * or a chat worked on there since, it has work of its own, and keeps all of it. Once purged, none of the `exists` checks match so it is
 * never read again. Binds: the check cutoff, the limit.
 */
const KEPT_DATA_CANDIDATES_SQL = `
  select b.instance_id, b.user_id, b.bot_id, c.machine_key, c.lane_id, null as device_id from cloud_bot_computers b
  join cloud_computers c on c.instance_id = b.instance_id and c.user_id = b.user_id
  where b.launched = 1 and (b.release_checked_at is null or b.release_checked_at < ?)
    and c.deleted_at is not null and c.machine_key is not null
    and (b.unlinked_at is null or not (
      exists (select 1 from cloud_lane_backups x where x.user_id = c.user_id and x.machine_key = c.machine_key and x.updated_at > b.unlinked_at)
      or exists (select 1 from cloud_chat_copies x where x.user_id = c.user_id and x.machine_key = c.machine_key and coalesce(x.last_activity_at, x.updated_at) > b.unlinked_at)
      or exists (select 1 from cloud_session_copies x where x.user_id = c.user_id and x.machine_key = c.machine_key and coalesce(x.last_activity_at, x.updated_at) > b.unlinked_at)
    ))
    and not exists (
      select 1 from cloud_computers o
      where o.user_id = c.user_id and o.machine_key = c.machine_key
        and o.instance_id <> c.instance_id and o.deleted_at is null and o.mac_delete_after_save_at is null
    )
    and not exists (select 1 from cloud_computers m where m.moving_from = c.instance_id and m.deleted_at is null)
    and not exists (
      with recursive next(instance_id) as (
        select v.target_instance_id from cloud_computer_moves v where v.source_instance_id = c.instance_id and v.user_id = c.user_id
        union
        select v.target_instance_id from next join cloud_computer_moves v on v.source_instance_id = next.instance_id and v.user_id = c.user_id
      )
      select 1 from next join cloud_computers o on o.instance_id = next.instance_id where o.deleted_at is null
    )
    and (
      exists (select 1 from cloud_chat_copies x where x.user_id = c.user_id and x.machine_key = c.machine_key)
      or exists (select 1 from cloud_lane_backups x where x.user_id = c.user_id and x.machine_key = c.machine_key and x.deleted_lane_id is null)
      or exists (select 1 from cloud_session_copies x where x.user_id = c.user_id and x.machine_key = c.machine_key)
      or exists (select 1 from cloud_fork_capsules x where x.user_id = c.user_id and x.machine_key = c.machine_key)
      or exists (select 1 from cloud_git_summaries x where x.user_id = c.user_id and x.machine_key = c.machine_key)
      or exists (select 1 from cloud_chat_messages x where x.user_id = c.user_id and x.machine_key = c.machine_key)
      or exists (select 1 from cloud_mention_snapshots x where x.user_id = c.user_id and x.machine_key = c.machine_key)
    )
  order by coalesce(b.release_checked_at, 0), b.instance_id
  limit ?`;

export async function runBotComputerReleases(env: RelayEnv, provider: CloudProvider, now = Date.now(), waitUntil?: CloudWaitUntil): Promise<void> {
  const relay = scoutFactsRelay(env);
  if (!relay) return;
  const candidates = (await env.DB.prepare(CANDIDATES_SQL).bind(now - CHECK_EVERY_MS, CHECKS_PER_TICK).all<Candidate>()).results ?? [];
  if (candidates.length > 0) {
    // Paced before the call: a relay that fails is asked again after the same wait, not every minute.
    await env.DB.prepare("update cloud_bot_computers set release_checked_at = ? where instance_id in (select value from json_each(?))")
      .bind(now, JSON.stringify(candidates.map((candidate) => candidate.instance_id))).run();
    const facts = await askRelay(relay, candidates);
    if (facts) {
      const inJobs = await computersInJobs(env);
      const freeable = candidates.filter((candidate) => !inJobs.has(candidate.instance_id) && scoutDeletedAndAlone(candidate, facts.get(candidate.user_id)));
      for (const candidate of freeable.slice(0, RELEASES_PER_TICK)) {
        // Asked again right before its delete: a scout homed on it since the batch's answer keeps it. A home that
        // lands after this wakes the computer to take its copy, and the delete holds only while the rest lasts.
        const fresh = await askRelay(relay, [candidate]);
        if (!scoutDeletedAndAlone(candidate, fresh?.get(candidate.user_id))) continue;
        await release(env, provider, candidate, now, waitUntil);
      }
    }
  }
  await purgeDeletedScoutKeptData(env, relay, now);
}

/**
 * Purges kept saved chats and lane backups left on already-deleted launched
 * computers of scouts deleted after moving off DAEX Cloud (e.g. `bot_moved`
 * to a local computer, then scout deleted later with no live cloud computer).
 */
async function purgeDeletedScoutKeptData(
  env: RelayEnv,
  relay: ScoutFactsRelay,
  now: number,
): Promise<void> {
  const candidates = (await env.DB.prepare(KEPT_DATA_CANDIDATES_SQL).bind(now - CHECK_EVERY_MS, CHECKS_PER_TICK).all<KeptDataCandidate>()).results ?? [];
  if (candidates.length === 0) return;
  await env.DB.prepare("update cloud_bot_computers set release_checked_at = ? where instance_id in (select value from json_each(?))")
    .bind(now, JSON.stringify(candidates.map((candidate) => candidate.instance_id))).run();
  const facts = await askRelay(relay, candidates);
  if (!facts) return;
  const purgeable = candidates.filter((candidate) => scoutDeletedAndAlone(candidate, facts.get(candidate.user_id)));
  for (const candidate of purgeable.slice(0, RELEASES_PER_TICK)) {
    const fresh = await askRelay(relay, [candidate]);
    if (!scoutDeletedAndAlone(candidate, fresh?.get(candidate.user_id))) continue;
    if (await purgeDeletedComputerSavedData(env, candidate, { now })) {
      logCloud("cloud.bot_kept_data_purged", { userId: candidate.user_id, instanceId: candidate.instance_id, botId: candidate.bot_id });
    }
  }
}

/** The scout is deleted for good, and no live scout's home names this computer. Unknown (no answer for the account) is no. */
function scoutDeletedAndAlone(candidate: Candidate, facts: AccountScoutFacts | undefined): boolean {
  if (!facts?.deleted.has(candidate.bot_id)) return false;
  return homedOn(facts, { instanceId: candidate.instance_id, machineKey: candidate.machine_key, deviceId: candidate.device_id })
    .every((botId) => botId === candidate.bot_id);
}

/** The relay's facts for these computers' accounts and scouts (`askScoutFacts`), or null when it didn't answer: nothing is freed then. */
async function askRelay(relay: ScoutFactsRelay, candidates: Candidate[]): Promise<Map<string, AccountScoutFacts> | null> {
  const byUser = new Map<string, Set<string>>();
  for (const candidate of candidates) (byUser.get(candidate.user_id) ?? byUser.set(candidate.user_id, new Set()).get(candidate.user_id)!).add(candidate.bot_id);
  return await askScoutFacts(relay, byUser);
}

/**
 * Deletes a deleted scout's computer. One that rests with its work saved goes
 * only while that rest lasts (`onlyIfRestedAt`; a refusal deletes nothing and
 * waits for the next check). One that never joined (`machine_key is null`,
 * `lane_id is null`, `backup_report_state is null`) takes a conditional
 * `idle_deleting_at` claim first, cancels its open launch only after the claim
 * holds, and gives the claim back on every way out where nothing was deleted.
 */
async function release(env: RelayEnv, provider: CloudProvider, candidate: Candidate, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const computer = await ownedComputer(env, candidate.user_id, candidate.instance_id);
  if (!computer || computer.bot_id !== candidate.bot_id) return;
  if (computer.moving_from != null || computer.update_state === "updating") return;
  const restedSaved = isRestingStatus(computer.status) && computer.backup_rest_at != null && computer.backup_report_state === "current";
  let claimedUnjoined = false;
  if (!restedSaved) {
    // One that joined, holds a lane, or reported a backup waits for a rest with its work saved.
    if (computer.machine_key != null || computer.lane_id != null || computer.backup_report_state != null) return;
    const claimed = await env.DB.prepare(`
      update cloud_computers set idle_deleting_at = ?
      where instance_id = ? and user_id = ? and deleted_at is null
        and (idle_deleting_at is null or idle_deleting_at < ?)
        and machine_key is null and lane_id is null and backup_report_state is null
    `).bind(now, computer.instance_id, computer.user_id, now - SAVED_DELETE_CLAIM_STALE_MS).run();
    if ((claimed.meta?.changes ?? 0) !== 1) return;
    claimedUnjoined = true;
  }
  const meta = { userId: candidate.user_id, instanceId: candidate.instance_id, botId: candidate.bot_id, reason: BOT_DELETED_DELETE_REASON };
  let deleted = false;
  try {
    if (claimedUnjoined) {
      await env.DB.prepare(`
        update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ?
        where instance_id = ? and user_id = ? and kind = 'bot' and state not in ('done', 'cancelled', 'failed')
      `).bind(now, computer.instance_id, computer.user_id).run();
    }
    const response = await deleteComputerAsAsked(env, computer, provider, {
      who: `${BRAND.NAME} (its ${BRAND.BOT_NOUN} was deleted)`,
      reason: BOT_DELETED_DELETE_REASON,
      ...(restedSaved ? { onlyIfRestedAt: computer.backup_rest_at } : {}),
    }, { now, waitUntil }, { origin: "system", claimed: claimedUnjoined });
    if (response.ok) {
      deleted = true;
      logCloud("cloud.bot_computer_freed", meta);
      return;
    }
    const code = await response.json().then((answer) => (answer as { error?: { code?: unknown } }).error?.code).catch(() => null);
    logCloud("cloud.bot_computer_free_waits", { ...meta, code: typeof code === "string" ? code : null });
    // DAEX can't look at one that never joined, now or later. The person hears it once, and it is theirs to delete.
    if (claimedUnjoined && code === CLOUD_WORK_NOT_SAVED_CODE) await env.DB.batch([unlinkBotStatement(env, computer.instance_id, now), tellItStaysStatement(env, computer, now)]);
  } catch (error) {
    if (error instanceof ComputerCloseError) deleted = true;
    reportCloudFailure("cloud.bot_computer_free_failed", { ...meta, code: error instanceof CloudProviderError ? error.code : "unknown" });
  } finally {
    if (claimedUnjoined && !deleted) await unclaimComputerDelete(env, computer.instance_id, now);
  }
}
