/**
 * What a save says of a computer that is to be deleted, and the save itself.
 * Nothing here decides that a computer may go: `deleteGate.ts` does, and it is
 * the only one that freezes a computer for a delete, always under its claim.
 */
import {
  CLOUD_BACKUP_NEVER_SAVED_SENTENCE,
  CLOUD_BACKUP_NOT_SAVED_SENTENCE,
  CLOUD_COMPUTER_COMMANDS,
  CLOUD_SAVE_ADE_TOO_OLD_SENTENCE,
  CLOUD_SAVE_CHATS_LEFT_SENTENCE,
  CLOUD_SAVE_CODEX_CLI_SENTENCE,
  CLOUD_SAVE_FILES_LEFT_SENTENCE,
  CLOUD_SAVE_PREPARE_FAILED_SENTENCE,
  type CloudInstance,
  type CloudSaveForRestReport,
} from "./contract";
import { commandWith, readResult } from "./computerCommands";
import { deleteClaimCutoff, notDeletingSql } from "./jobs";
import { backupNotSavedReason } from "./laneBackups";
import { isMeteredStatus } from "./plans";
import { CloudProviderError, isGoneError, type CloudProvider } from "./provider";
import { logCloud, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/** Why the computer stays: a sentence for the person, and a code for the log and the client. `unsaved`: because its work isn't saved. */
export type DeleteRefusal = { code: string; reason: string; unsaved?: true };

/** A resting computer that never reported a save: kept, with no email (nothing failed). */
export const BACKUP_NEVER_SAVED_CODE = "backup_never_saved";
export const BACKUP_NOT_CURRENT_CODE = "backup_not_current";
/** A save that worked, and that doesn't say it has everything: an older DAEX made it, or a chat or a file was left out. */
export const BACKUP_INCOMPLETE_CODE = "backup_incomplete";
/** What a save's own refusal reads: expected, so a log line and no alert. */
export const BACKUP_STATE_CODES: ReadonlySet<string> = new Set([BACKUP_NOT_CURRENT_CODE, BACKUP_NEVER_SAVED_CODE, BACKUP_INCOMPLETE_CODE]);

/** Interrupt and save the chats first (40 s, as the 0-hours stop); the computer also freezes new work until the delete (`cloudDeleteFreeze.ts` in ade-cli). */
const PREPARE_FOR_DELETE_COMMAND = commandWith(CLOUD_COMPUTER_COMMANDS.prepareForDelete);
const PREPARE_TIMEOUT_MS = 90_000;
const UNFREEZE_COMMAND = commandWith(CLOUD_COMPUTER_COMMANDS.unfreeze);
const UNFREEZE_TIMEOUT_MS = 45_000;
/** Capsules, CLI and shell copies, Git summaries and lane backups, so the lane reads and continues with no computer (CONTRACTS 4). */
const SAVE_FOR_REST_COMMAND = commandWith(CLOUD_COMPUTER_COMMANDS.saveForRest);
/** Capsules upload up to 20 MB each and a lane backup up to 50 MB: bounded all the same. */
const SAVE_FOR_REST_TIMEOUT_MS = 4 * 60_000;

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

// Diagnostic evidence for idle cleanup only. A missing confirmation doesn't establish a failed save.
type HoldStage = "no_report" | "no_active_report" | "report_failed" | "rest_unconfirmed"
  | "proof_missing" | "ignored_unconfirmed" | "chats_unconfirmed" | "unknown";

function reportAge(at: number | null | undefined, now: number) {
  if (at == null || !Number.isFinite(at) || at <= 0 || at > now) return "report_age_unknown";
  const days = (now - at) / 86_400_000;
  return days < 1 ? "report_under_day" : days < 7 ? "report_under_week" : "report_week_plus";
}

export type SaveRefusal = DeleteRefusal & { ok: false; diagnostic?: { stage: HoldStage; signal: ReturnType<typeof reportAge> } };

/**
 * Whether the computer's last save holds everything on it: when it rests from
 * that save (null: it is awake), else why not. Reads rows only. `restingOnly`:
 * it must rest with it. The time of the rest is only ever set for the save the
 * rest came right after (`markRestedWithBackups`), and any start clears it: a
 * crash, a stop at 0 hours or the provider's own stop leaves none. A computer
 * that never reported a save rested before its DAEX saved lane work: nothing
 * failed, and its next rest saves it. `chats`: false when the person deletes
 * them too, so one that couldn't be saved keeps nothing.
 */
export async function lastSave(
  env: Pick<CloudEnv, "DB">, instanceId: string,
  { chats, restingOnly, idleCheckAt }: { chats: boolean; restingOnly: boolean; idleCheckAt?: number },
): Promise<{ ok: true; reportId: string; restedAt: number | null } | SaveRefusal> {
  const row = await env.DB.prepare(`
    select c.backup_rest_at, c.backup_report_at, c.backup_report_id, c.backup_report_state, c.backup_problems_json, s.all_saved, s.ignored_saved,
      exists (
        select 1 from cloud_fork_capsules f
        where f.user_id = c.user_id and f.instance_id = c.instance_id
          and f.session_kind = 'cli' and f.provider = 'codex' and f.committed_at is not null
          and f.codex_cli_verified_key is not f.r2_key
          and not exists (
            select 1 from json_each(s.codex_cli_uploads) upload
            where s.all_saved = 1 and json_extract(upload.value, '$.chat_id') = f.chat_id
              and json_extract(upload.value, '$.r2_key') = f.r2_key
          )
          -- The same computer may have registered under a new key. Only
          -- its later verified save of this same conversation replaces it.
          and not exists (
            select 1 from cloud_fork_capsules fresh
            where fresh.user_id = f.user_id and fresh.machine_key = c.machine_key and fresh.chat_id = f.chat_id
              and fresh.instance_id = f.instance_id and fresh.session_kind = 'cli' and fresh.provider = 'codex'
              and fresh.committed_at > f.committed_at and fresh.codex_cli_verified_key = fresh.r2_key
          )
      ) as unverified_codex_cli
    from cloud_computers c left join cloud_computer_saves s on s.instance_id = c.instance_id and s.user_id = c.user_id and s.report_id = c.backup_report_id
    where c.instance_id = ?
  `).bind(instanceId).first<Pick<ComputerRow, "backup_rest_at" | "backup_report_at" | "backup_report_id" | "backup_report_state" | "backup_problems_json"> & {
    all_saved: number | null; ignored_saved: number | null; unverified_codex_cli: number;
  }>();
  const no = (code: string, reason: string, stage: HoldStage): SaveRefusal => ({
    ok: false, code, reason, unsaved: true,
    ...(idleCheckAt == null ? {} : { diagnostic: { stage, signal: reportAge(row?.backup_report_id == null ? null : row.backup_report_at, idleCheckAt) } }),
  });
  // A failed refresh cannot vouch for an older CLI or remove the warning
  // the person needs before deleting the only copy of its parent turns.
  if (chats && row?.unverified_codex_cli) return no(BACKUP_INCOMPLETE_CODE, CLOUD_SAVE_CODEX_CLI_SENTENCE, "chats_unconfirmed");
  if (row?.backup_report_id == null) {
    // A wake can clear the active report but leave the previous timestamp.
    return no(BACKUP_NEVER_SAVED_CODE, CLOUD_BACKUP_NEVER_SAVED_SENTENCE, !row ? "unknown" : row.backup_report_at == null ? "no_report" : "no_active_report");
  }
  if (row.backup_report_state !== "current" || (restingOnly && row.backup_rest_at == null)) {
    return no(BACKUP_NOT_CURRENT_CODE, backupNotSavedReason(row),
      row.backup_report_state === "failed" ? "report_failed" : row.backup_report_state === "current" ? "rest_unconfirmed" : "unknown");
  }
  // ignored_saved is NOT NULL on a matching save. Zero includes clients that omitted the field.
  if (row.ignored_saved !== 1) return no(BACKUP_INCOMPLETE_CODE, CLOUD_SAVE_FILES_LEFT_SENTENCE,
    row.ignored_saved === null ? "proof_missing" : row.ignored_saved === 0 ? "ignored_unconfirmed" : "unknown");
  if (chats && row.all_saved !== 1) return no(BACKUP_INCOMPLETE_CODE, CLOUD_SAVE_CHATS_LEFT_SENTENCE,
    row.all_saved === 0 ? "chats_unconfirmed" : "unknown");
  return { ok: true, reportId: row.backup_report_id, restedAt: row.backup_rest_at ?? null };
}

/**
 * The save of an awake computer that is to be deleted: its own DAEX stops its
 * agents, freezes new work and saves its chats, then saves fork capsules,
 * copies and every lane's work with the files git ignores. Null when that very
 * save says it has everything, else why the computer stays. Nothing is
 * committed or pushed, and nothing wakes. The caller holds the delete's claim,
 * and ends the freeze (`unfreezeComputer`) when the computer stays, whatever
 * this answers or throws.
 */
export async function saveFrozen(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, reason: string, chats: boolean): Promise<DeleteRefusal | null> {
  const no = (code: string, why: string): DeleteRefusal => ({ code, reason: why, unsaved: true });
  try {
    const prepared = await provider.exec(computer.instance_id, PREPARE_FOR_DELETE_COMMAND, PREPARE_TIMEOUT_MS);
    if (!prepareConfirmed(prepared.exitCode, prepared.stdout)) return no("prepare_stop_failed", CLOUD_SAVE_PREPARE_FAILED_SENTENCE);
    const saved = await provider.exec(computer.instance_id, SAVE_FOR_REST_COMMAND, SAVE_FOR_REST_TIMEOUT_MS);
    const report = saved.exitCode === 0 ? readResult(saved.stdout) as Partial<CloudSaveForRestReport> | null : null;
    const reportId = report?.backups && typeof report.backups === "object" ? report.backups.reportId ?? null : null;
    logCloud("cloud.save_for_rest", {
      instanceId: computer.instance_id,
      reason,
      ok: report?.ok === true,
      capsules: Number(report?.capsules) || 0,
      sessions: Number(report?.sessions) || 0,
      git: Number(report?.git) || 0,
      backups: report?.backups?.state ?? "none",
    });
    if (!reportId) return no("backup_unsupported", CLOUD_SAVE_ADE_TOO_OLD_SENTENCE);
    const last = await lastSave(env, computer.instance_id, { chats, restingOnly: false });
    if (!last.ok) return last;
    return last.reportId === reportId ? null : no(BACKUP_NOT_CURRENT_CODE, CLOUD_BACKUP_NOT_SAVED_SENTENCE);
  } catch (error) {
    if (!(error instanceof CloudProviderError)) throw error;
    // Also a 404 of the command alone: whether the computer is gone, only its own read says (`readInstance`).
    reportCloudFailure("cloud.save_before_delete_failed", { instanceId: computer.instance_id, reason, code: error.code });
    return no(error.code, SAVE_UNREACHABLE_SENTENCE);
  }
}

const SAVE_UNREACHABLE_SENTENCE = "DAEX Cloud couldn't reach the computer to save its work.";

/**
 * Ends the freeze of a computer that is not deleted or put to sleep after all,
 * so it takes work again at once, not when the freeze runs out (10 minutes).
 * Only the freeze's owner ends it: a delete names its claim (`heldAt`), and
 * without one no delete may hold the computer. Best effort, and only on a
 * computer that is awake: exec wakes a sleeping computer, and a sleeping one
 * does no work.
 */
export async function unfreezeComputer(env: CloudEnv, provider: CloudProvider, instanceId: string, heldAt: number | null = null): Promise<void> {
  try {
    const stays = await env.DB.prepare(`select 1 from cloud_computers where instance_id = ? and deleted_at is null and mac_delete_after_save_at is null and (${notDeletingSql("cloud_computers")} or idle_deleting_at = ?)`)
      .bind(instanceId, deleteClaimCutoff(Date.now()), heldAt).first();
    if (!stays) return;
    const instance = await provider.getInstance(instanceId);
    if (!isMeteredStatus(instance.status)) return;
    const result = await provider.exec(instanceId, UNFREEZE_COMMAND, UNFREEZE_TIMEOUT_MS);
    logCloud("cloud.delete_freeze_ended", { instanceId, exitCode: result.exitCode });
  } catch (error) {
    // The freeze ends on its own.
    logCloud("cloud.delete_freeze_end_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
  }
}

/**
 * `ade cloud prepare-stop --json` confirmed the computer is quiet: it ran,
 * no chat turn is still running, every saved chat was written, and it didn't
 * run out of time. Anything else (an older ADE, a timeout) keeps the computer.
 */
function prepareConfirmed(exitCode: number, stdout: string): boolean {
  if (exitCode !== 0) return false;
  const result = readResult(stdout);
  return result != null && result.stillRunning === 0 && result.chatsNotUploaded === 0 && result.timedOut === false;
}
