/**
 * Why a Mac's start waits (`cloud_macs`, migration 0169): its drive's last
 * save, or a hold of DAEX's own while NoMac has no place for it. Kept beside
 * `cloud_computers`, which is at D1's column limit. `withBotLinks` puts it on
 * the row (`mac_wait`) of a Mac that is queued or starting.
 *
 * A wait belongs to the state it was written in (`wait_since` is that state's
 * `mac_state_at`), so a Mac that moved on needs no write to forget it.
 */

import type { MacSession } from "./macNomac";
import type { CloudDb, ComputerRow, StatusGuard } from "./store";

export type MacWait = {
  since: number;
  reason: string;
  /** When NoMac expects the drive's save to end; null when it didn't say, or for any other wait. */
  savingUntil: number | null;
  /** When DAEX gives a held start up; null for a start that waits at NoMac. */
  expiresAt: number | null;
};

/** The reason of a wait for the drive's last save. */
export const MAC_WAIT_DRIVE_SAVING = "drive_saving";
/** The expected end is kept to this step, so a session read each tick rewrites the row only when it moves. */
const DRIVE_SAVING_STEP_MS = 30_000;

/** A session that waits for its drive's save, with when NoMac expects that to end (null when it can't say); null for one that doesn't wait. */
export function driveSaveOfSession(session: MacSession | null, now: number): { until: number | null } | null {
  const waiting = session?.drive?.waiting_for_save;
  if (waiting == null || waiting === false) return null;
  const raw = typeof waiting === "number" ? waiting : typeof waiting === "object" ? waiting.eta_seconds ?? waiting.seconds_remaining : null;
  const seconds = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 3_600) : null;
  return { until: seconds == null ? null : Math.ceil((now + seconds * 1000) / DRIVE_SAVING_STEP_MS) * DRIVE_SAVING_STEP_MS };
}

/* ---- The marks from before migration 0169 ---- */

/**
 * `mac_start_failed` of a start that waited for its drive's save, as the
 * Worker before migration 0169 wrote it: this, or `drive_saving@<ms>`. Only
 * read and cleared now. It is no failure (`CLOUD_MAC_START_FAILED_SENTENCES`
 * has no such key).
 */
const LEGACY_MARK = "drive_saving";
export const isLegacyDriveSavingMark = (value: string | null | undefined): boolean =>
  value === LEGACY_MARK || (typeof value === "string" && value.startsWith(`${LEGACY_MARK}@`));

/** SQL: `mac_start_failed` without such a mark. A real failure stays. */
export const MAC_START_FAILED_WITHOUT_MARK_SQL = `case when mac_start_failed = '${LEGACY_MARK}' or mac_start_failed like '${LEGACY_MARK}@%' then null else mac_start_failed end`;

/* ---- Reads ---- */

/** What the wait's reads need of a row. `mac_wait` undefined: the row was read without it. */
export type MacWaitRow = Pick<ComputerRow, "mac_state" | "mac_state_at" | "mac_start_failed"> & Partial<Pick<ComputerRow, "mac_wait">>;

const isWaiting = (row: Pick<ComputerRow, "mac_state">): boolean => row.mac_state === "queued" || row.mac_state === "starting";

/** The wait of the state the Mac is in now, or null. */
export function macWaitOf(row: MacWaitRow): MacWait | null {
  return isWaiting(row) && row.mac_wait != null && row.mac_wait.since === row.mac_state_at ? row.mac_wait : null;
}

/** The drive's save this start waits for, with the seconds left when NoMac said (0 once past); null when it waits for none. */
export function macDriveSavingOf(row: MacWaitRow, now: number): { secondsLeft: number | null } | null {
  if (!isWaiting(row)) return null;
  const wait = macWaitOf(row);
  let until: number | null;
  if (wait) {
    if (wait.reason !== MAC_WAIT_DRIVE_SAVING) return null;
    until = wait.savingUntil;
  } else {
    if (!isLegacyDriveSavingMark(row.mac_start_failed)) return null;
    until = Number(row.mac_start_failed!.slice(LEGACY_MARK.length + 1)) || null;
  }
  return { secondsLeft: until == null ? null : Math.max(0, Math.ceil((until - now) / 1000)) };
}

/** Puts each waiting Mac's wait on its row. No read when no row waits. */
export async function withMacWaits(env: CloudDb, rows: Array<Pick<ComputerRow, "instance_id"> & Partial<Pick<ComputerRow, "mac_state" | "mac_wait">>>): Promise<void> {
  const waiting = rows.filter((row) => row.mac_state != null && isWaiting({ mac_state: row.mac_state }));
  if (!waiting.length) return;
  const found = await env.DB.prepare(`
    select computer_id, wait_since, queue_reason, drive_saving_until, queue_expires_at from cloud_macs
    where queue_reason is not null and computer_id in (select value from json_each(?))
  `).bind(JSON.stringify(waiting.map((row) => row.instance_id)))
    .all<{ computer_id: string; wait_since: number; queue_reason: string; drive_saving_until: number | null; queue_expires_at: number | null }>();
  const byId = new Map((found.results ?? []).map((wait) => [wait.computer_id, wait]));
  for (const row of waiting) {
    const wait = byId.get(row.instance_id);
    row.mac_wait = wait ? { since: wait.wait_since, reason: wait.queue_reason, savingUntil: wait.drive_saving_until, expiresAt: wait.queue_expires_at } : null;
  }
}

/* ---- Writes ---- */

/**
 * Writes the wait of the state the computer is in once the statements before
 * this one in its batch ran. `guard`: over `cloud_computers`, that they landed.
 */
export function macWaitStatement(
  env: CloudDb,
  instanceId: string,
  wait: { reason: string; savingUntil?: number | null; holdMs?: number },
  now: number,
  guard: StatusGuard,
): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_macs (computer_id, wait_since, queue_reason, drive_saving_until, queue_expires_at, updated_at)
    select instance_id, mac_state_at, ?, ?, mac_state_at + ?, ? from cloud_computers
    where instance_id = ? and deleted_at is null and mac_state in ('queued', 'starting') and ${guard.sql}
    on conflict (computer_id) do update set wait_since = excluded.wait_since, queue_reason = excluded.queue_reason,
      drive_saving_until = excluded.drive_saving_until, queue_expires_at = excluded.queue_expires_at, updated_at = excluded.updated_at
  `).bind(wait.reason, wait.savingUntil ?? null, wait.holdMs ?? null, now, instanceId, ...guard.binds);
}

/** Ends a wait inside a state that goes on (a session that still starts, its drive saved). */
export function macWaitOverStatement(env: CloudDb, instanceId: string, now: number, guard: StatusGuard): D1PreparedStatement {
  return env.DB.prepare(`
    update cloud_macs set wait_since = null, queue_reason = null, drive_saving_until = null, queue_expires_at = null, updated_at = ?
    where computer_id = ? and queue_reason is not null and ${guard.sql}
  `).bind(now, instanceId, ...guard.binds);
}
