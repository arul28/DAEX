/**
 * The one gate every delete of a cloud computer passes. `deleteComputer`
 * (`store.ts`) and the marks of an owed delete (`owedDeletes.ts`) take a
 * `DeletePass`, and nothing outside this file can make one.
 *
 * **The order is always the same.** First the claim: from then on nothing
 * starts on the computer, no job takes it, and no other delete touches it. Then
 * the proof, read by the gate itself under that claim. Then the delete. A
 * caller hands in no proof: what it passes (`DeleteAsk`) only says how far the
 * gate may go, or adds a reason to refuse.
 *
 * **The whole list of proofs** (`findProof`). A computer goes only when:
 * 1. `gone`: the provider has no such computer. Only its row is closed: the
 *    provider is never asked to delete it, so a wrong answer deletes nothing.
 * 2. `account_deleted`: the account's own row says that it is deleted.
 * 3. `answered`: a person said "delete without a copy" for this computer, in
 *    this very delete, after their screen named what is lost
 *    (`cloud_delete_asks`).
 * 4. `replaced`: another computer took its place, and is there. The old one's
 *    DAEX is still held from before the copy, and it sent every file.
 * 5. `unfinished_copy`: it is the new end of the server's move or copy that
 *    deletes it, whose own row says that it stopped before anyone got it, and
 *    the old computer is there (or no file was ever sent).
 * 6. `unused_launch`: the launch that made it is there, still owns it, is
 *    cancelled or failed, never started its agent, and nobody used the
 *    computer. A launch's row that is missing proves nothing.
 * 7. `rested_save`: it sleeps, and has slept without a break since a save that
 *    says it has everything. The sleep is the freeze. A sleep that did not
 *    come right after its own save has no such mark, and the provider's own
 *    history must show that sleep and no start since (`sleptSince`).
 * 8. `fresh_save`: it is awake, and saved everything just now, frozen, under
 *    this claim.
 * 9. `free_idle_expired`: it is a resting Free-plan computer (not Paid/Gifted,
 *    not blocked, not out-of-hours, not PR-watched, not starting) whose in-app
 *    idle warning deadline elapsed (3 days, or 2 days for >40 GB disks without
 *    event wakes), verified directly from D1 under this claim.
 *
 * One that never joined the account has no save proof of its own: a command
 * can have written files on it, and DAEX can't look. On Paid/Gifted plans only
 * the person's word deletes it; on the Free plan `free_idle_expired` still
 * deletes abandoned computers after their in-app warning deadline elapses so
 * unjoined Free VMs never linger indefinitely.
 *
 * A save counts only when it says itself that it has the files git ignores; an
 * older DAEX never says so. When a delete does not happen, the gate ends the
 * freeze while it still holds the claim, and then gives the claim back.
 *
 * **A delete that is cut off still ends.** What a person asked is written down
 * with the claim (`cloud_delete_asks`). When its request died, the minute tick
 * does it once more if it saves the work first, and else ends it
 * (`deleteAsks.ts`): `answered` counts for the request the person made only.
 * One the provider did before the request died is closed with what was asked
 * (`closedComputerStatements`), so its undo is there.
 */
import { captureCloudWork, workRefusal } from "./analytics";
import { isCloudBlocked } from "./blocks";
import {
  ComputerCloseError,
  deleteComputer,
  hydrateUpstreamCredits,
  isCompAccount,
  isOutOfHoursFor,
  liveUsedMilli,
  logCloud,
  reportCloudFailure,
  withBotLinks,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
  type DeleteArgs,
} from "./store";
import {
  CLOUD_IDLE_BIG_DISK_OVER_GB,
  CLOUD_IDLE_CLEANUP_DAYS,
  CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT,
  CLOUD_BACKUP_NOT_SAVED_SENTENCE,
  CLOUD_PR_WAKE_MAX_AGE_MS,
  cloudIdleCleanupDays,
  type CloudInstance,
  type CloudLaneWithoutComputer,
} from "./contract";
import { CLOUD_MACHINE_KEY_METADATA, MOVE_STILL_HELD_COMMAND, moveStillHeld } from "./computerCommands";
import { dropAskStatements, writeAskStatement, type DeleteNote } from "./deleteAskRows";
import { BACKUP_NOT_CURRENT_CODE, lastSave, readInstance, saveFrozen, unfreezeComputer, type DeleteRefusal } from "./deleteSave";
import { claimComputerDelete, unclaimComputerDelete } from "./jobs";
import { laneFactsOf, laneFactsOfRow, markKeepLaneStatement, mergeLaneFacts, namesLane, unmarkKeepLaneStatement, type CloudLaneFacts } from "./lanesWithoutComputer";
import { LAUNCH_AGENT_STAGE, launchComputerInUse, type LaunchComputerRow } from "./launchComputerUse";
import { MAC_DELETE_FAILED_CODE, MAC_DELETE_WAIT_SENTENCES, MAC_START_CLAIM_MS, MAC_START_HELD, isMacRow, macStoppedForDelete, markMacDeleteAfterSave, type MacDeleteAfterSave } from "./macProvider";
import { oweDelete } from "./owedDeletes";
import { isMeteredStatus, isRestingStatus } from "./plans";
import { CloudProviderError, isGoneError, TRY_AGAIN_CODE, type CloudEvent, type CloudProvider } from "./provider";
import { timerIdleSql } from "./timerIdle";

export const WORK_CHANGED_CODE = "work_changed";
export const COMPUTER_AWAKE_CODE = "computer_awake";
export const NO_LANE_CODE = "no_lane";
const COMPUTER_AWAKE_MESSAGE = "The DAEX Cloud computer is awake, so its saved copy may be older than its work.";
/** A delete whose save or work check read a state that has ended since: someone used the computer after it. */
export const WORK_CHANGED_MESSAGE = "This computer was used after DAEX checked its work, so it wasn't deleted. Check again, then delete.";
const NOT_AS_COPIED_MESSAGE = "The old computer worked again after its files were copied, so DAEX kept it.";
const NO_LANE_MESSAGE = "DAEX Cloud doesn't know a lane on this computer, so there is no lane to keep. Nothing was deleted.";
const NOT_JOINED_MESSAGE = "This computer never finished its setup, so DAEX can't see if it holds work.";
const NO_PROOF_CODE = "computer_in_use";
const NO_PROOF_MESSAGE = "This computer may hold work that isn't saved, so DAEX kept it.";

type Proof = "gone" | "account_deleted" | "answered" | "replaced" | "unfinished_copy" | "unused_launch" | "rested_save" | "fresh_save" | "free_idle_expired" | "owed";

/** Not exported: the one way to a pass. */
let makePass: (computer: ComputerRow, instance: CloudInstance | null, proof: Proof, events: CloudEvent[] | null) => DeletePass;

/**
 * That a computer passed the gate. Its private part and constructor keep every other file from making one; a cast is
 * refused by `check-repo-invariants.mjs`. The files that take one import the type only: this file imports them.
 */
export class DeletePass {
  readonly #computer: ComputerRow;
  /** `events`: its starts and sleeps, read before the delete because they go with it. Null: not read. */
  private constructor(computer: ComputerRow, readonly instance: CloudInstance | null, readonly proof: Proof, readonly events: CloudEvent[] | null) {
    this.#computer = computer;
  }
  /** The computer that may go: every delete and every mark reads it here. */
  get computer(): ComputerRow {
    return this.#computer;
  }
  static {
    makePass = (computer, instance, proof, events) => new DeletePass(computer, instance, proof, events);
  }
}
/** What a delete lets the gate do. None of it is a proof, and none of it can make a pass on its own. */
export type DeleteAsk = {
  /** The claim's time. `heldByCaller`: the caller took the claim at this time in a write of its own (the gate checks that it stands). */
  at: number;
  heldByCaller?: boolean;
  /** The job that deletes it, which is no reason to say no; and what else the claim waits for (`claimComputerDelete`). */
  ownJob?: string | null;
  waits?: boolean;
  notUpdating?: boolean;
  /** `make`: an awake computer is saved now. `rest`: it goes only from a sleep with everything saved. `none`: no save counts, so a computer someone used stays. */
  save: "make" | "rest" | "none";
  /** The person deletes the chats too: one that couldn't be saved keeps nothing. */
  chatsGo?: boolean;
  /** What the person or the caller read was of this rest: a start since is work they never heard of. */
  restedAt?: number | null;
  /** The end of a move or a size change: only the copy counts, so newer work on the old computer keeps it. */
  replaced?: boolean;
  /** Free-plan idle deadline elapsed after in-app warning lead time; verified directly from D1 under claim. */
  freeIdleExpired?: boolean;
  /** What else the delete depends on, read again under the claim. False: it stays. */
  stands?: () => Promise<boolean>;
  /** What the person asked, written down with the claim: their "delete without a copy" is read back from there, and it counts for this delete only. */
  note?: DeleteNote;
};

/** The computer that took this one's place on the account, joined: a size change's or a move's new computer. */
export async function tookItsPlace(env: CloudEnv, computer: Pick<ComputerRow, "instance_id" | "user_id">): Promise<string | null> {
  return (await env.DB.prepare(`
    select t.instance_id from cloud_computers t where t.user_id = ?2 and t.deleted_at is null and t.mac_delete_after_save_at is null and t.machine_key is not null and t.instance_id not like 'pending:%'
      and (t.moving_from = ?1 or t.instance_id in (select target_instance_id from cloud_computer_moves where source_instance_id = ?1 and user_id = ?2)) limit 1
  `).bind(computer.instance_id, computer.user_id).first<{ instance_id: string }>())?.instance_id ?? null;
}

const accountDeleted = async (env: CloudEnv, computer: ComputerRow): Promise<boolean> =>
  await env.DB.prepare("select 1 from cloud_accounts where user_id = ? and deleted_at is not null").bind(computer.user_id).first() != null;

/** The new end of the server's move or copy that undoes itself now (`undoMove`, `undoCopy`): nobody got it, and the old computer has it all. */
async function unfinishedCopy(env: CloudEnv, provider: Pick<CloudProvider, "getInstance">, computer: ComputerRow, jobId: string): Promise<boolean> {
  const job = await env.DB.prepare(`
    select j.kind, s.instance_id as source, json_extract(j.facts_json, '$.copyStartedAt') as copied from cloud_jobs j
      left join cloud_computers s on s.instance_id = coalesce(j.source_instance_id, json_extract(j.params_json, '$.sourceInstanceId')) and s.user_id = j.user_id and s.deleted_at is null and s.mac_delete_after_save_at is null
    where j.job_id = ?4 and j.user_id = ?1 and j.kind in ('move', 'copy') and j.state in ('failed', 'cancelled') and j.step = 'undo' and coalesce(j.source_deleted, 0) = 0
      and (j.target_instance_id = ?2 or j.target_launch_id = ?3)
      and not exists (select 1 from cloud_computer_moves m where m.target_instance_id = ?2)
      and not (j.kind = 'copy' and exists (select 1 from cloud_launches l where l.launch_id = j.target_launch_id and l.state = 'done'))
    limit 1
  `).bind(computer.user_id, computer.instance_id, computer.request_id ?? null, jobId).first<{ kind: string; source: string | null; copied: number | null }>();
  if (!job) return false;
  if (job.kind === "move" && job.copied == null) return true;
  return job.source != null && await readInstance(provider, job.source) != null;
}

/** The computer of a launch that ended before its agent, which nobody used. Never a move's or a copy's: those go by their job. */
async function unusedLaunch(env: CloudEnv, computer: ComputerRow): Promise<boolean> {
  const launch = await env.DB.prepare(`
    select l.* from cloud_launches l join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id and c.request_id = l.launch_id
    where c.instance_id = ? and l.user_id = ? and l.state in ('cancelled', 'failed', 'retrying') and coalesce(l.error, '') <> ?
      and not exists (select 1 from cloud_jobs j where j.target_launch_id = l.launch_id or j.target_instance_id = c.instance_id)
      and not exists (
        select 1 from json_each(case when json_valid(l.stages_json) then l.stages_json else '[]' end)
        where json_extract(value, '$.id') = ? and coalesce(json_extract(value, '$.status'), 'pending') not in ('pending', 'skipped')
      )
    limit 1
  `).bind(computer.instance_id, computer.user_id, CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, LAUNCH_AGENT_STAGE).first<LaunchComputerRow>();
  return launch != null && !await launchComputerInUse(env, launch, Date.now());
}

/** Its starts and sleeps as the provider knows them, from the rest on; null when they can't be read. */
async function readEvents(
  provider: Pick<CloudProvider, "instanceEvents">,
  computer: ComputerRow,
  options?: { allowGone?: boolean },
): Promise<CloudEvent[] | null> {
  try {
    return await provider.instanceEvents(computer.instance_id, computer.backup_rest_at ?? undefined);
  } catch (error) {
    // An owed delete may already be gone at the provider (whose event history goes with the instance).
    if (options?.allowGone && isGoneError(error)) return null;
    reportCloudFailure("cloud.delete_events_read_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return null;
  }
}

/** So long after its mark a rest's own sleep shows: the save before it, and the minute it is billed on. A later sleep is another one. */
const REST_SHOWN_WITHIN_MS = 5 * 60_000;

/**
 * Whether the provider's history shows the sleep of the rest at `restedAt` and no start since, by itself or for a request
 * DAEX never saw. Without that sleep the history doesn't reach back to the rest. Its times are on the minute after the change.
 */
const sleptSince = (events: CloudEvent[], restedAt: number): boolean => {
  const since = events.filter((event) => event.at * 1000 >= restedAt);
  return since.some((event) => event.at * 1000 - restedAt < REST_SHOWN_WITHIN_MS) && since.every((event) => event.type === "instance.slept" || event.type === "instance.stopped");
};

/** Why a computer that couldn't be saved stays. One that never joined the account has nothing on it that could save. */
const notSaved = (computer: ComputerRow, instance: CloudInstance, why: DeleteRefusal): DeleteRefusal =>
  computer.machine_key == null && !instance.metadata?.[CLOUD_MACHINE_KEY_METADATA] ? { ...why, reason: NOT_JOINED_MESSAGE } : why;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Self-contained D1 verification for `free_idle_expired` under the delete claim.
 * Never trusts caller flags: re-verifies Free plan (non-comp), not blocked, not
 * out-of-hours, resting (and not mid-Mac-start), not PR-watched, not used/kept
 * since warning, and deadline elapsed respecting big-disk event-wake protection.
 */
async function verifyFreeIdleExpired(
  env: CloudEnv,
  computer: ComputerRow,
  instance: CloudInstance,
  ask: DeleteAsk,
  changed: DeleteRefusal,
): Promise<{ proof: "free_idle_expired" | "account_deleted" } | DeleteRefusal> {
  if (isMeteredStatus(instance.status) || !isRestingStatus(instance.status)) {
    return { code: COMPUTER_AWAKE_CODE, reason: COMPUTER_AWAKE_MESSAGE };
  }
  const [account, row, ownedRes, prWake, blocked] = await Promise.all([
    env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(computer.user_id).first<AccountRow>(),
    env.DB.prepare(`
      select c.deleted_at, c.awake_since, c.last_awake_at, c.created_at, c.idle_kept_at,
        c.idle_warned_at, c.idle_deletes_at, c.idle_claimed_at, c.last_active_at,
        c.disk_gb, c.disk_confirmed_gb, c.multiplier_milli,
        c.provider, c.mac_start_token, c.mac_session_id, c.mac_state,
        ${timerIdleSql("c")} as timer_idle_since
      from cloud_computers c where c.instance_id = ?
    `).bind(computer.instance_id).first<Pick<
      ComputerRow,
      | "deleted_at" | "awake_since" | "last_awake_at" | "created_at" | "idle_kept_at"
      | "idle_warned_at" | "idle_deletes_at" | "idle_claimed_at" | "last_active_at"
      | "disk_gb" | "disk_confirmed_gb" | "multiplier_milli"
      | "provider" | "mac_start_token" | "mac_session_id" | "mac_state"
    > & { timer_idle_since: number | null }>(),
    env.DB.prepare("select * from cloud_computers where user_id = ? and deleted_at is null").bind(computer.user_id).all<ComputerRow>(),
    env.DB.prepare("select 1 from cloud_pr_wakes where user_id = ? and instance_id = ? and pr_state = 'open' and updated_at >= ? limit 1")
      .bind(computer.user_id, computer.instance_id, Math.trunc(ask.at - CLOUD_PR_WAKE_MAX_AGE_MS)).first(),
    isCloudBlocked(env, computer.user_id),
  ]);
  if (!account) return changed;
  if (account.deleted_at != null) return { proof: "account_deleted" };
  if (blocked || account.plan !== "free" || isCompAccount(account)) return changed;
  if (!row || row.deleted_at != null || row.awake_since != null || prWake != null) return changed;
  if (row.provider === "nomac") {
    const tokenMs = row.mac_start_token != null ? Number.parseInt(row.mac_start_token, 10) : NaN;
    const macStartInFlight = row.mac_start_token != null
      && (row.mac_start_token === MAC_START_HELD || !(Number.isFinite(tokenMs) && tokenMs > 0 && tokenMs <= ask.at - MAC_START_CLAIM_MS));
    if (macStartInFlight || row.mac_session_id != null || (row.mac_state ?? "stopped") !== "stopped") {
      return changed;
    }
  }
  if (row.idle_warned_at == null || row.idle_deletes_at == null || row.idle_deletes_at > ask.at) return changed;
  const owned = ownedRes.results ?? [];
  await Promise.all([hydrateUpstreamCredits(env, [account]), withBotLinks(env, owned)]);
  if (isOutOfHoursFor(account, liveUsedMilli(account, owned, ask.at), row.multiplier_milli)) return changed;
  const since = Math.max(row.timer_idle_since ?? row.last_awake_at ?? row.created_at, account.hours_restored_at ?? 0, row.idle_kept_at ?? 0);
  if (row.idle_warned_at < since) return changed;
  if (row.last_active_at != null && row.idle_claimed_at != null && row.last_active_at > row.idle_claimed_at) return changed;
  if (row.last_awake_at != null && row.idle_claimed_at != null && row.last_awake_at > row.idle_claimed_at) return changed;
  const diskGb = row.disk_confirmed_gb ?? row.disk_gb;
  let requiredDays = cloudIdleCleanupDays("free", diskGb);
  if (diskGb > CLOUD_IDLE_BIG_DISK_OVER_GB && requiredDays < CLOUD_IDLE_CLEANUP_DAYS.free) {
    const hasEventWake = await env.DB.prepare(`
      select 1 from cloud_event_wakes ew where ew.instance_id = ?
        and (coalesce(ew.filter_json, '') not like '{%' or exists (
          select 1 from json_each(ew.filter_json, '$.waits') w where unixepoch(json_extract(w.value, '$.waitUntil')) > ?
        )) limit 1
    `).bind(computer.instance_id, Math.trunc(ask.at / 1000)).first();
    if (hasEventWake) requiredDays = CLOUD_IDLE_CLEANUP_DAYS.free;
  }
  if (row.idle_deletes_at < since + requiredDays * DAY_MS) return changed;
  return { proof: "free_idle_expired" };
}

/** The proof that lets this computer go, or why it stays: the list in this file's header, in its order. `freeze` is told before the computer is frozen. */
async function findProof(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, instance: CloudInstance | null, events: CloudEvent[] | null, ask: DeleteAsk, reason: string, freeze: () => void): Promise<{ proof: Proof } | DeleteRefusal> {
  if (!instance) return { proof: "gone" };
  if (await accountDeleted(env, computer)) return { proof: "account_deleted" };
  const changed: DeleteRefusal = { code: WORK_CHANGED_CODE, reason: WORK_CHANGED_MESSAGE };
  const awake = isMeteredStatus(instance.status);
  if (ask.restedAt != null) {
    if (awake) return { code: COMPUTER_AWAKE_CODE, reason: COMPUTER_AWAKE_MESSAGE };
    if (!await env.DB.prepare("select 1 from cloud_computers where instance_id = ? and backup_rest_at = ?").bind(computer.instance_id, ask.restedAt).first()) return changed;
  }
  if (ask.stands && !await ask.stands()) return changed;
  if (await env.DB.prepare("select 1 from cloud_delete_asks where instance_id = ? and user_id = ? and asked_at = ? and without_copy = 1").bind(computer.instance_id, computer.user_id, ask.at).first()) return { proof: "answered" };
  if (ask.replaced) {
    const taker = await tookItsPlace(env, computer);
    if (!taker || await readInstance(provider, taker) == null) return { code: WORK_CHANGED_CODE, reason: "The computer that took this one's place isn't there any more, so this one wasn't deleted." };
    // Asleep, it can't say so without a start, which would end the hold.
    const held = awake && moveStillHeld((await provider.exec(computer.instance_id, MOVE_STILL_HELD_COMMAND, 30_000)).stdout);
    return held ? { proof: "replaced" } : { code: WORK_CHANGED_CODE, reason: NOT_AS_COPIED_MESSAGE };
  }
  if (ask.ownJob && await unfinishedCopy(env, provider, computer, ask.ownJob)) return { proof: "unfinished_copy" };
  if (await unusedLaunch(env, computer)) return { proof: "unused_launch" };
  if (ask.save === "none") {
    if (ask.freeIdleExpired === true) return verifyFreeIdleExpired(env, computer, instance, ask, changed);
    return { code: NO_PROOF_CODE, reason: NO_PROOF_MESSAGE };
  }
  const chats = ask.chatsGo !== true;
  if (!awake) {
    const saved = await lastSave(env, computer.instance_id, { chats, restingOnly: true });
    if (saved.ok && isRestingStatus(instance.status) && (isMacRow(computer) || (events != null && sleptSince(events, saved.restedAt!)))) {
      return { proof: "rested_save" };
    }
    // Free-plan idle deletes still try `rested_save` first, and fall back to `free_idle_expired` if the
    // save or provider event history (`sleptSince`) couldn't prove a current resting save.
    if (ask.freeIdleExpired === true) return verifyFreeIdleExpired(env, computer, instance, ask, changed);
    if (!saved.ok) return notSaved(computer, instance, saved);
    return { code: BACKUP_NOT_CURRENT_CODE, reason: CLOUD_BACKUP_NOT_SAVED_SENTENCE, unsaved: true };
  }
  if (ask.save === "rest") return { code: COMPUTER_AWAKE_CODE, reason: COMPUTER_AWAKE_MESSAGE };
  freeze();
  const unsaved = await saveFrozen(env, provider, computer, reason, chats).catch((error: unknown) => {
    captureCloudWork(env, computer, "save_before_delete", "failed", "exception", Date.now());
    throw error;
  });
  captureCloudWork(env, computer, "save_before_delete", unsaved ? "failed" : "completed", unsaved ? workRefusal(unsaved.code) : null, Date.now());
  // Deleted meanwhile: the save couldn't reach it, and nothing is left to keep.
  if (unsaved) return await readInstance(provider, computer.instance_id) == null ? { proof: "gone" } : notSaved(computer, instance, unsaved);
  return { proof: "fresh_save" };
}

/** Whether the claim taken at `at` still stands, or the computer's row is closed (nothing to claim). */
async function holdsClaim(env: CloudEnv, instanceId: string, at: number): Promise<boolean> {
  const row = await env.DB.prepare("select idle_deleting_at from cloud_computers where instance_id = ? and deleted_at is null").bind(instanceId).first<Pick<ComputerRow, "idle_deleting_at">>();
  return !row || row.idle_deleting_at === at;
}

/**
 * Nothing was deleted: the freeze of this delete ends first, while its claim still keeps every other delete away, then the
 * claim, with what was asked. Not a claim the caller took, of a computer the provider doesn't have or didn't tell of
 * (`there` false): an earlier delete may have done it, and the claim ties what it left to do to the close.
 */
async function giveBack(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, ask: DeleteAsk, frozen: boolean, there: boolean): Promise<void> {
  if (ask.heldByCaller && !there) return;
  if (frozen) await unfreezeComputer(env, provider, computer.instance_id, ask.at);
  await unclaimComputerDelete(env, computer.instance_id, ask.at, dropAskStatements(env, computer.instance_id, ask.at));
}

/** Passes one delete, or says why the computer stays. The claim and the freeze hold from here until the row closes; a refusal or a throw gives them back. */
async function passDeleteGate(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, ask: DeleteAsk, reason: string): Promise<{ ok: true; pass: DeletePass; frozen: boolean } | ({ ok: false } & DeleteRefusal)> {
  // A deleted account's computers go whatever else works on them, so its deletes take no claim.
  const unclaimed = !ask.heldByCaller && await accountDeleted(env, computer);
  if (!ask.heldByCaller) {
    const held = unclaimed ? null
      : await claimComputerDelete(env, computer.instance_id, ask.at, { ownJob: ask.ownJob ?? null, waits: ask.waits === true, notUpdating: ask.notUpdating === true }, ask.note && writeAskStatement(env, computer, ask.at, ask.note));
    if (held) {
      // An earlier delete went through at the provider and couldn't close the row: its claim stands, and only the close is left.
      if (held.code === "computer_deleting" && await readInstance(provider, computer.instance_id) == null) return { ok: true, pass: makePass(computer, null, "gone", null), frozen: false };
      return { ok: false, code: held.code, reason: held.message };
    }
  }
  let frozen = false;
  let there = false;
  try {
    const instance = await readInstance(provider, computer.instance_id);
    there = instance != null;
    // Before the proof: a rest counts only with them, and the log of the delete keeps them.
    const events = instance && await readEvents(provider, computer);
    const found = await findProof(env, provider, computer, instance, events, ask, reason, () => { frozen = true; });
    // Another delete's claim, or none: whatever was read above may change under it. A save takes minutes, and what the
    // caller counts on may have changed too.
    const refused = !("proof" in found) ? found
      : (unclaimed || await holdsClaim(env, computer.instance_id, ask.at)) && (found.proof === "gone" || !ask.stands || await ask.stands()) ? null
        : { code: WORK_CHANGED_CODE, reason: WORK_CHANGED_MESSAGE };
    if (!refused && "proof" in found) {
      logCloud("cloud.delete_gate_passed", { instanceId: computer.instance_id, reason, proof: found.proof });
      return { ok: true, pass: makePass(computer, found.proof === "gone" ? null : instance, found.proof, events), frozen };
    }
    await giveBack(env, provider, computer, ask, frozen, there);
    logCloud("cloud.delete_gate_refused", { instanceId: computer.instance_id, reason, code: refused!.code });
    return { ok: false, ...refused! };
  } catch (error) {
    await giveBack(env, provider, computer, ask, frozen, there);
    throw error;
  }
}

/**
 * The pass of a delete that passed before and that the provider still has to
 * finish: its mark is on the row (`owedDeletes.ts`, `markMacDeleteAfterSave`),
 * which only a pass can write, and it refuses every start. Null when the mark
 * is not there any more.
 */
export async function passOwedDelete(env: CloudEnv, provider: Pick<CloudProvider, "instanceEvents">, computer: ComputerRow): Promise<DeletePass | null> {
  const marked = await env.DB.prepare("select 1 from cloud_computers where instance_id = ? and deleted_at is null and mac_delete_after_save_at is not null and mac_delete_after_save_at = ?")
    .bind(computer.instance_id, computer.mac_delete_after_save_at ?? null).first();
  return marked ? makePass(computer, null, "owed", await readEvents(provider, computer, { allowGone: true })) : null;
}

/** The provider said no: the computer is there as it was. Anything else (a time-out, no answer, a 5xx) may have deleted it. */
const isRefusal = (error: unknown): boolean =>
  error instanceof CloudProviderError && ((error.status >= 400 && error.status < 500 && error.status !== 408) || error.code === MAC_DELETE_FAILED_CODE);

/** The lane a delete keeps: its reason, the branch the caller just read, and whether the delete needs a lane to keep. */
export type KeepLane = { reason: CloudLaneWithoutComputer["reason"]; branch?: string | null; facts?: CloudLaneFacts; required?: boolean };

/**
 * One delete, from the gate to the closed row, keeping its lane when
 * `keepLane` asks for it.
 *
 * - A refusal, by the gate or by the provider, gives everything back: the
 *   lane's mark, the freeze, the claim.
 * - A provider that didn't answer may have deleted the computer. It is `owed`
 *   then: the claim and the freeze stay, it is stopped and refuses every start,
 *   it is gone for the person and costs nothing, and the sweep asks until the
 *   provider confirms (`owedDeletes.ts`). So is one deleted with only its row
 *   still open, and a Mac whose drive still saves.
 * - `owe`: a refusal of the provider is owed too, for a delete nobody waits for.
 * - One that the provider said it doesn't have (`gone`) is never owed, or the
 *   sweep would ask for its delete. With its close failed, the row stays as it
 *   is, its lane's mark too, and the next look at the provider closes it.
 * - `after`: what runs once it is gone, kept on the row from its close on.
 */
export async function deleteThroughGate(...args: Parameters<typeof runDelete>) {
  const [env, , computer, by, options] = args;
  // Account erasure can race anonymization, including when the provider is already gone.
  if (by.who === "system" && by.reason === "account_deleted") return runDelete(...args);
  const action = options.keepLane ? "free" : "delete";
  const result = await runDelete(...args).catch((error: unknown) => {
    captureCloudWork(env, computer, action, "failed", "exception", Date.now());
    throw error;
  });
  if (!result.ok) captureCloudWork(env, computer, action, "held", workRefusal(result.code), Date.now());
  else if (result.proof !== "account_deleted") {
    captureCloudWork(env, computer, action, result.state === "owed" ? "pending" : "completed",
      result.proof === "answered" || result.proof === "free_idle_expired" ? "without_copy" : result.proof === "gone" ? "gone" : null, Date.now());
  }
  return result;
}

async function runDelete(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  by: DeleteArgs,
  { ask, keepLane = null, after, owe = false }: { ask: DeleteAsk; keepLane?: KeepLane | null; after?: MacDeleteAfterSave["after"]; owe?: boolean },
): Promise<{ ok: true; state: "deleted" | "owed"; lane: CloudLaneFacts; laneKept: boolean; proof: string } | ({ ok: false } & DeleteRefusal)> {
  const gate = await passDeleteGate(env, provider, computer, ask, by.reason);
  if (!gate.ok) return gate;
  const { pass, frozen } = gate;
  const lane = keepLane?.facts ?? mergeLaneFacts(laneFactsOfRow(computer), laneFactsOf(pass.instance?.metadata));
  if (keepLane?.branch) lane.branch = keepLane.branch;
  const laneKept = keepLane != null && namesLane(lane);
  const done = (state: "deleted" | "owed") => ({ ok: true as const, state, lane, laneKept, proof: pass.proof });
  const stays = async (): Promise<void> => {
    if (laneKept) {
      await unmarkKeepLaneStatement(env, computer.instance_id).run().catch((error: unknown) =>
        reportCloudFailure("cloud.keep_lane_unmark_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" }));
    }
    await giveBack(env, provider, computer, ask, frozen, pass.proof !== "gone");
  };
  if (keepLane?.required && !laneKept) {
    await stays();
    return { ok: false, code: NO_LANE_CODE, reason: NO_LANE_MESSAGE };
  }
  try {
    if (laneKept) await markKeepLaneStatement(env, computer, lane, keepLane!.reason).run();
    // A plain delete keeps no lane, even after an earlier one that didn't finish.
    else if (computer.lane_keep_reason) await unmarkKeepLaneStatement(env, computer.instance_id).run();
  } catch (error) {
    await stays();
    throw error;
  }
  try {
    await deleteComputer(env, provider, pass, { ...by, after: laneKept ? undefined : after }, Date.now());
    return done("deleted");
  } catch (error) {
    // Its rows are being erased with the account, whose own delete and tick try again: nothing is left to mark or to give back.
    if (pass.proof === "account_deleted") throw error;
    if (pass.proof === "gone") {
      await giveBack(env, provider, computer, ask, frozen, false);
      throw error;
    }
    const closeLeft = error instanceof ComputerCloseError;
    const why: MacDeleteAfterSave = { who: by.who, reason: by.reason, ...(laneKept ? { wasFree: true } : after ? { after } : {}) };
    if (closeLeft) reportCloudFailure("cloud.delete_close_failed", { instanceId: computer.instance_id, reason: by.reason, message: error.message });
    if (!closeLeft && isMacRow(computer) && error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE) {
      // Its session still shuts down, or its drive still saves. Stopped for sure, it waits for that; else it may still run.
      if (await macStoppedForDelete(env, computer.instance_id)) {
        await markMacDeleteAfterSave(env, pass, why, Date.now());
        logCloud("cloud.mac_delete_after_save", { userId: computer.user_id, instanceId: computer.instance_id, reason: by.reason });
        return done("owed");
      }
      if (!owe) {
        logCloud("cloud.mac_delete_stop_failed", { userId: computer.user_id, instanceId: computer.instance_id, reason: by.reason });
        await stays();
        throw new CloudProviderError(MAC_DELETE_WAIT_SENTENCES.notStopped, TRY_AGAIN_CODE, 503);
      }
    } else if (!closeLeft && !owe && isRefusal(error)) {
      await stays();
      throw error;
    }
    // From here the computer is or may be gone: when the mark can't be written, the claim still keeps every start away.
    await oweDelete(env, provider, pass, why, Date.now(), error);
    return done("owed");
  }
}
