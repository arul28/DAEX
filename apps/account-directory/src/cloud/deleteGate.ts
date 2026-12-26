/**
 * The one gate every delete of a cloud computer passes. `deleteComputer`
 * (`store.ts`) takes a `DeletePass`, and only `passDeleteGate` makes one, so no
 * path decides on its own that a computer may go.
 *
 * A computer goes only for one of these reasons (`DeleteGround`):
 * - **saved**: a save holds everything on it. The save is the last word on the
 *   computer (this very report, and this very rest when it rests), it is
 *   complete, and it says itself that it has the files git ignores. An older
 *   DAEX never says so, and then the computer stays: its count of such files is
 *   from another moment and proves nothing.
 * - **asked**: the person was told that work can be lost, and said to delete
 *   this computer anyway. No cleanup has this ground.
 * - **moved**: another computer took its place, with its files.
 *
 * Two kinds of delete have no work to lose, and get their pass with no look
 * (`passFor`): **unused** (a launch that never finished, or the new end of a
 * move or a copy that stopped: the old one has it all), and **decided** (the
 * sweep of a delete that was let go before, or of a deleted account).
 *
 * The order is always: the claim (from then on nothing starts on it), then the
 * reads again, then the delete. "Gone at the provider" is only what its own
 * read of the computer says (`getInstance`): a 404 of a command on it is not.
 */
import { CLOUD_BACKUP_NEVER_SAVED_SENTENCE, CLOUD_SAVE_CHATS_LEFT_SENTENCE, CLOUD_SAVE_FILES_LEFT_SENTENCE, type CloudInstance, type CloudLaneWithoutComputer } from "./contract";
import { claimComputerDelete, unclaimComputerDelete } from "./jobs";
import { backupNotSavedReason } from "./laneBackups";
import { markKeepLaneStatement, unmarkKeepLaneStatement, type CloudLaneFacts } from "./lanesWithoutComputer";
import { isMacRow, markMacDeleteAfterSave } from "./macProvider";
import { unfreezeComputer } from "./planCleanup";
import { isMeteredStatus } from "./plans";
import { CloudProviderError, isGoneError, type CloudProvider } from "./provider";
import { ComputerCloseError, deleteComputer, reportCloudFailure, type CloudEnv, type ComputerRow, type DeleteArgs } from "./store";

/** The very report a save ended with; for a computer that rests with it, since when; and whether its chats must be in it too (they go only when the person deletes them). */
export type SavedReport = { reportId: string | null; restedAt: number | null; chats: boolean };

/** The ground of a delete that found its computer gone while it saved: it holds only while the computer really is gone. */
export const NOTHING_SAVED: SavedReport = { reportId: null, restedAt: null, chats: false };

export type DeleteGround =
  /** `stands`: what else this delete depends on, read again under the claim (an archive: nothing else waits for the computer). */
  | { kind: "saved"; saved: SavedReport; stands?: () => Promise<boolean> }
  /** `restedAt`: what the person was told was read from this rest, so a start since is work they never heard of. */
  | { kind: "asked"; restedAt: number | null }
  | { kind: "moved" };

declare const passed: unique symbol;
/** That a computer passed the gate. Made here only. */
export type DeletePass = { readonly computer: ComputerRow; readonly instance: CloudInstance | null; readonly [passed]: true };

/** Why the computer stays: a sentence for the person, and a code for the log and the client. */
export type DeleteRefusal = { code: string; reason: string };

/** A resting computer that never reported a save: kept, with no email (nothing failed). */
export const BACKUP_NEVER_SAVED_CODE = "backup_never_saved";
export const BACKUP_NOT_CURRENT_CODE = "backup_not_current";
/** A save that worked, and that doesn't say it has everything: an older DAEX made it, or a chat or a file was left out. */
export const BACKUP_INCOMPLETE_CODE = "backup_incomplete";
/** What a save's own refusal reads: expected, so a log line and no alert. */
export const BACKUP_STATE_CODES: ReadonlySet<string> = new Set([BACKUP_NOT_CURRENT_CODE, BACKUP_NEVER_SAVED_CODE, BACKUP_INCOMPLETE_CODE]);
export const WORK_CHANGED_CODE = "work_changed";
export const COMPUTER_AWAKE_CODE = "computer_awake";
export const COMPUTER_AWAKE_MESSAGE = "The DAEX Cloud computer is awake, so its saved copy may be older than its work.";
/** A delete whose save or work check read a state that has ended since: someone used the computer after it. */
export const WORK_CHANGED_MESSAGE = "This computer was used after DAEX checked its work, so it wasn't deleted. Check again, then delete.";

/** The provider's own word on a computer: null only when it has no such computer. Any other failure is thrown. */
export async function readInstance(provider: Pick<CloudProvider, "getInstance">, instanceId: string): Promise<CloudInstance | null> {
  try {
    const instance = await provider.getInstance(instanceId);
    return instance.status === "deleted" ? null : instance;
  } catch (error) {
    if (isGoneError(error)) return null;
    throw error;
  }
}

/** A command on a computer whose 404 means "gone" only when the computer's own read says so too: the two are separate services of the provider. */
export async function execOrGone(provider: CloudProvider, instanceId: string, command: string, timeoutMs: number): Promise<Awaited<ReturnType<CloudProvider["exec"]>>> {
  try {
    return await provider.exec(instanceId, command, timeoutMs);
  } catch (error) {
    if (!isGoneError(error) || await readInstance(provider, instanceId) == null) throw error;
    throw new CloudProviderError("The computer didn't take the command.", "exec_unavailable", 502);
  }
}

/**
 * Whether the computer's last save holds everything on it: the save itself
 * when it does, else why not. Reads rows only. `restingOnly`: it must rest with
 * it. A computer that never reported a save rested before its DAEX saved lane
 * work: nothing failed, and its next rest saves it.
 */
export async function lastSave(env: Pick<CloudEnv, "DB">, instanceId: string, { chats, restingOnly }: { chats: boolean; restingOnly: boolean }): Promise<{ ok: true; saved: SavedReport } | ({ ok: false } & DeleteRefusal)> {
  const row = await env.DB.prepare(`
    select c.backup_rest_at, c.backup_report_id, c.backup_report_state, c.backup_problems_json, s.all_saved, s.ignored_saved
    from cloud_computers c left join cloud_computer_saves s on s.instance_id = c.instance_id and s.report_id = c.backup_report_id
    where c.instance_id = ?
  `).bind(instanceId).first<Pick<ComputerRow, "backup_rest_at" | "backup_report_id" | "backup_report_state" | "backup_problems_json"> & { all_saved: number | null; ignored_saved: number | null }>();
  if (row?.backup_report_id == null) return { ok: false, code: BACKUP_NEVER_SAVED_CODE, reason: CLOUD_BACKUP_NEVER_SAVED_SENTENCE };
  if (row.backup_report_state !== "current" || (restingOnly && row.backup_rest_at == null)) return { ok: false, code: BACKUP_NOT_CURRENT_CODE, reason: backupNotSavedReason(row) };
  if (row.ignored_saved !== 1) return { ok: false, code: BACKUP_INCOMPLETE_CODE, reason: CLOUD_SAVE_FILES_LEFT_SENTENCE };
  if (chats && row.all_saved !== 1) return { ok: false, code: BACKUP_INCOMPLETE_CODE, reason: CLOUD_SAVE_CHATS_LEFT_SENTENCE };
  return { ok: true, saved: { reportId: row.backup_report_id, restedAt: row.backup_rest_at ?? null, chats } };
}

/** The computer that took this one's place, still there and joined: a size change's new computer. */
export async function tookItsPlace(env: CloudEnv, computer: ComputerRow): Promise<boolean> {
  return await env.DB.prepare(`
    select 1 from cloud_computers t where t.user_id = ?2 and t.deleted_at is null and t.mac_delete_after_save_at is null and t.machine_key is not null and t.instance_id not like 'pending:%'
      and (t.moving_from = ?1 or t.instance_id in (select target_instance_id from cloud_computer_moves where source_instance_id = ?1 and user_id = ?2)) limit 1
  `).bind(computer.instance_id, computer.user_id).first() != null;
}

/** Why the ground doesn't hold now; null when it does. */
async function groundRefusal(env: CloudEnv, computer: ComputerRow, ground: DeleteGround, instance: CloudInstance | null): Promise<DeleteRefusal | null> {
  // Really gone: nothing is left to lose, and only its row is to close.
  if (!instance) return null;
  if (ground.kind === "moved") {
    return await tookItsPlace(env, computer) ? null : { code: WORK_CHANGED_CODE, reason: "The computer that took this one's place isn't there any more, so this one wasn't deleted." };
  }
  if (ground.kind === "asked") {
    if (ground.restedAt == null) return null;
    if (isMeteredStatus(instance.status)) return { code: COMPUTER_AWAKE_CODE, reason: COMPUTER_AWAKE_MESSAGE };
    const rests = await env.DB.prepare("select 1 from cloud_computers where instance_id = ? and backup_rest_at = ?").bind(computer.instance_id, ground.restedAt).first();
    return rests ? null : { code: WORK_CHANGED_CODE, reason: WORK_CHANGED_MESSAGE };
  }
  const { saved } = ground;
  if (saved.restedAt != null && isMeteredStatus(instance.status)) return { code: COMPUTER_AWAKE_CODE, reason: COMPUTER_AWAKE_MESSAGE };
  const now = await lastSave(env, computer.instance_id, { chats: saved.chats, restingOnly: saved.restedAt != null });
  if (now.ok && now.saved.reportId === saved.reportId && (saved.restedAt == null || now.saved.restedAt === saved.restedAt) && (!ground.stands || await ground.stands())) return null;
  return { code: WORK_CHANGED_CODE, reason: WORK_CHANGED_MESSAGE };
}

/** The delete's claim: taken by the caller at `heldAt` in a write of its own, or taken here (`claimComputerDelete`). */
export type DeleteClaim = { heldAt: number } | { at: number; ownJob?: string | null; waits?: boolean; notUpdating?: boolean };

/**
 * Passes one delete, or says why the computer stays. The claim holds from here
 * until the row closes; a refusal or a throw gives it back, so the computer
 * takes work again.
 */
export async function passDeleteGate(
  env: CloudEnv,
  provider: Pick<CloudProvider, "getInstance">,
  computer: ComputerRow,
  ground: DeleteGround,
  claim: DeleteClaim,
): Promise<{ ok: true; pass: DeletePass } | ({ ok: false } & DeleteRefusal)> {
  const at = "heldAt" in claim ? claim.heldAt : claim.at;
  if (!("heldAt" in claim)) {
    const held = await claimComputerDelete(env, computer.instance_id, at, { ownJob: claim.ownJob ?? null, waits: claim.waits === true, notUpdating: claim.notUpdating === true });
    if (held) {
      // An earlier delete went through at the provider and couldn't close the row: its claim stands, and only the close is left.
      if (held.code === "computer_deleting" && await readInstance(provider, computer.instance_id) == null) return { ok: true, pass: { computer, instance: null } as DeletePass };
      return { ok: false, code: held.code, reason: held.message };
    }
  }
  try {
    const instance = await readInstance(provider, computer.instance_id);
    const refused = await groundRefusal(env, computer, ground, instance)
      // Another delete's claim, or none: whatever was read above may change under it.
      ?? (await holdsClaim(env, computer.instance_id, at) ? null : { code: WORK_CHANGED_CODE, reason: WORK_CHANGED_MESSAGE });
    if (!refused) return { ok: true, pass: { computer, instance } as DeletePass };
    await unclaimComputerDelete(env, computer.instance_id, at);
    return { ok: false, ...refused };
  } catch (error) {
    await unclaimComputerDelete(env, computer.instance_id, at);
    throw error;
  }
}

/** The claim taken at `at` still stands, or the computer's row is closed (nothing to claim). */
async function holdsClaim(env: CloudEnv, instanceId: string, at: number): Promise<boolean> {
  const row = await env.DB.prepare("select idle_deleting_at from cloud_computers where instance_id = ? and deleted_at is null").bind(instanceId).first<Pick<ComputerRow, "idle_deleting_at">>();
  return !row || row.idle_deleting_at === at;
}

/**
 * The server's own delete of a computer, from the gate to the closed row,
 * keeping its lane when `keepLane` names one. A refusal or a failed delete
 * gives everything back: the claim, the lane's mark, and the freeze of an awake
 * computer (`frozen`). Deleted with only its row still open
 * (`ComputerCloseError`) is deleted: the row keeps its marks, and the tick that
 * finds the computer gone closes it and keeps the lane. A Mac is listed from
 * that row, so no tick finds it gone: it is marked for the sweep, whose delete
 * finds nothing left and closes the row.
 */
export async function deleteThroughGate(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  by: DeleteArgs,
  { ground, claim, keepLane = null, frozen = false }: {
    ground: DeleteGround;
    claim: DeleteClaim;
    keepLane?: { lane: CloudLaneFacts; reason: CloudLaneWithoutComputer["reason"] } | null;
    frozen?: boolean;
  },
): Promise<{ ok: true } | ({ ok: false } & DeleteRefusal)> {
  const claimedAt = "heldAt" in claim ? claim.heldAt : claim.at;
  const thaw = async (): Promise<void> => {
    if (frozen) await unfreezeComputer(env, provider, computer.instance_id);
  };
  let gate: Awaited<ReturnType<typeof passDeleteGate>>;
  try {
    gate = await passDeleteGate(env, provider, computer, ground, claim);
  } catch (error) {
    await thaw();
    throw error;
  }
  if (!gate.ok) {
    await thaw();
    return gate;
  }
  try {
    if (keepLane) await markKeepLaneStatement(env, computer, keepLane.lane, keepLane.reason).run();
    await deleteComputer(env, provider, gate.pass, by, Date.now());
  } catch (error) {
    if (error instanceof ComputerCloseError) {
      reportCloudFailure("cloud.cleanup_close_failed", { instanceId: computer.instance_id, reason: by.reason, message: error.message });
      if (isMacRow(computer)) {
        await markMacDeleteAfterSave(env, computer, { who: by.who, reason: by.reason }, Date.now()).catch((markError: unknown) =>
          reportCloudFailure("cloud.cleanup_close_mark_failed", { instanceId: computer.instance_id, message: markError instanceof Error ? markError.message : "unknown" }));
      }
      return { ok: true };
    }
    await unclaimComputerDelete(env, computer.instance_id, claimedAt);
    if (keepLane) await unmarkKeepLaneStatement(env, computer.instance_id).run();
    await thaw();
    throw error;
  }
  return { ok: true };
}

/** The pass of a computer with no work to lose, or whose delete was decided before. The word says which, for the reader. */
export const passFor = (computer: ComputerRow, _why: "unused" | "decided"): DeletePass => ({ computer, instance: null }) as DeletePass;
