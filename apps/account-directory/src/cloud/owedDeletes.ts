/**
 * Owed deletes: a computer that is gone for the person while its provider
 * still has to delete it. Two things owe one: a cancelled launch whose delete
 * the provider refused (`markDeleteOwed` in `launches.ts`), and a borrowed
 * computer, deleted itself or with its chat (`markBorrowedComputerOwed` in
 * `runnerComputers.ts`). `mac_delete_after_save_at`
 * marks it and `mac_delete_after_save_json` holds its `DeleteOwed`; it charges
 * nothing from the mark on (`deleteOwedMeterStatements`), and the sweep
 * (`deleteOwedComputers`) tries every tick until the provider lets it go.
 */

import { isMacRow, macStoppedForDelete, type MacDeleteAfterSave } from "./macProvider";
import { isRestingStatus } from "./plans";
import { CloudProviderError, TRY_AGAIN_CODE, type CloudProvider } from "./provider";
import { ComputerCloseError, deleteComputer, deleteOwedMeterStatements, logCloud, reportCloudFailure, statusChangeStatements, type CloudEnv, type ComputerRow } from "./store";
import { passFor } from "./deleteGate";

/** Failed tries after which an owed delete is reported, then every `DELETE_OWED_REPORT_EVERY` more (one try a tick, a minute). */
const DELETE_OWED_REPORT_AFTER = 10;
const DELETE_OWED_REPORT_EVERY = 60;
const DELETE_OWED_STOP_REASON = "delete_owed";

/**
 * Who and why, what runs once it is gone (`after`), and who owes it: `launchId` for a cancelled launch, `runnerChatId`
 * for a borrowed computer. `asked`: that computer was deleted itself, not with its chat, so it goes whoever holds it.
 */
export type DeleteOwed = MacDeleteAfterSave & { owed: true; launchId: string | null; runnerChatId?: string; asked?: true; tries: number; code: string; triedAt: number };

export const providerCodeOf = (error: unknown): string => error instanceof CloudProviderError ? error.code : error instanceof Error ? error.name : "unknown";

/**
 * The server's own stop of a computer whose delete is owed, written as such:
 * its status and a `stop` power row with reason `delete_owed` (a Mac's stop
 * writes its own, with the same reason), never left for the tick to log as a
 * stop it saw (`seen_by_tick`). A stop that fails changes nothing: the
 * computer charges nothing either way, and the next tick tries again.
 */
export async function stopOwedComputer(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, now: number): Promise<void> {
  // One that still starts is stopped too, or it finishes its start and runs until the provider takes the delete.
  if (isRestingStatus(computer.status)) return;
  try {
    const status = await provider.stopInstance(computer.instance_id, DELETE_OWED_STOP_REASON);
    if (isMacRow(computer)) return;
    const statements = statusChangeStatements(env, computer, status, now, DELETE_OWED_STOP_REASON);
    if (statements.length) await env.DB.batch(statements);
  } catch (error) {
    logCloud("cloud.delete_owed_stop_failed", { instanceId: computer.instance_id, code: providerCodeOf(error) });
  }
}

/** Rewrites the mark of a computer still marked as it was read. A write that fails leaves the old mark, which the next tick tries again. */
async function rewriteMark(env: CloudEnv, computer: ComputerRow, mark: MacDeleteAfterSave | DeleteOwed): Promise<void> {
  try {
    await env.DB.prepare("update cloud_computers set mac_delete_after_save_json = ? where instance_id = ? and deleted_at is null and mac_delete_after_save_at = ?")
      .bind(JSON.stringify(mark), computer.instance_id, computer.mac_delete_after_save_at).run();
  } catch (error) {
    reportCloudFailure("cloud.delete_owed_update_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * One try of an owed delete, right after its mark or from the sweep. True when
 * the computer is gone and its row closed: its `after` runs then
 * (`runAfterSteps`, or the next tick when the caller doesn't). Never throws: a Mac whose drive
 * still saves waits as any Mac's delete does (no longer owed), and any other
 * failure counts the try, stops the computer if it is awake, and is reported
 * after `DELETE_OWED_REPORT_AFTER`.
 */
export async function tryOwedDelete(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, owed: DeleteOwed, now: number): Promise<boolean> {
  const why: MacDeleteAfterSave = { who: owed.who, reason: owed.reason, ...(owed.after ? { after: owed.after } : {}) };
  const tries = owed.tries + 1;
  const facts = { launchId: owed.launchId, runnerChatId: owed.runnerChatId ?? null, instanceId: computer.instance_id, tries };
  try {
    // The meter still runs: a tick that read the row before its mark opened it after, or the write that frees the time
    // from the mark on failed. What ran before the mark stays charged.
    if (computer.awake_since != null && computer.awake_since <= now) {
      await env.DB.batch(deleteOwedMeterStatements(env, computer, Math.max(computer.awake_since, computer.mac_delete_after_save_at ?? now)));
    }
    await deleteComputer(env, provider, passFor(computer, "decided"), why, now);
    logCloud("cloud.delete_owed_done", facts);
    return true;
  } catch (error) {
    if (isMacRow(computer) && error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE
      && await macStoppedForDelete(env, computer.instance_id).catch(() => false)) {
      await rewriteMark(env, computer, why);
      logCloud("cloud.mac_delete_after_save", { userId: computer.user_id, instanceId: computer.instance_id, reason: owed.reason });
      return false;
    }
    const code = providerCodeOf(error);
    await rewriteMark(env, computer, { ...owed, tries, code, triedAt: now });
    logCloud("cloud.delete_owed_try_failed", { ...facts, code });
    if (tries === DELETE_OWED_REPORT_AFTER || (tries > DELETE_OWED_REPORT_AFTER && (tries - DELETE_OWED_REPORT_AFTER) % DELETE_OWED_REPORT_EVERY === 0)) {
      reportCloudFailure("cloud.delete_owed_stuck", { ...facts, code });
    }
    if (error instanceof ComputerCloseError) {
      // The provider deleted it, only its row stayed open: nothing is left to stop, and the next try closes the row.
      reportCloudFailure("cloud.delete_owed_close_failed", { instanceId: computer.instance_id, message: error.message });
    } else {
      await stopOwedComputer(env, provider, computer, now);
    }
    return false;
  }
}
