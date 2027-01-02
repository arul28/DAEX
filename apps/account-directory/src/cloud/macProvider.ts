/**
 * The DAEX Cloud Mac: a cloud computer of a second kind, run on NoMac, beside
 * Agent 37's Linux computers (`provider.ts`). Docs: "The DAEX Cloud Mac" in
 * `docs/features/ade-cloud/README.md`.
 *
 * A Mac is a `cloud_computers` row like any computer (`provider = 'nomac'`,
 * `os = 'mac'`), so the plan's computer limit, the lane it holds, the idle
 * cleanup, the message queue and account deletion treat it as one. What is
 * different lives here:
 *
 * - **It exists only while it runs.** NoMac has no sleep: a stop deletes the
 *   Mac and keeps only its 20 GB drive, under the label `adem:<instanceId>`.
 *   A start (a wake) is a new Mac on the same drive. The row's
 *   `mac_session_id` is the Mac it has now; null while it is stopped.
 * - **`status` stays in the old words** (`starting`, `running`, `stopped`) so
 *   the meter, the tick and an older app read it as a computer that stops and
 *   starts; `mac_state` says more (`CloudMacStateName`).
 * - **The brain is started by the server.** NoMac takes no env and runs no
 *   script at start, so once a Mac is ready the server runs one boot job on
 *   it (`bootMac`), once per session: the brain on the drive starts, and a
 *   first boot also gets its launch's join code, worked out again from the
 *   launch's salt (never stored).
 * - **NoMac's own limits never surprise ADE.** Each session's time limit and
 *   spend cap are what the account's credits allow (at most
 *   `MAC_RUN_MINUTES`); its idle limit is as long as its time limit, so ADE's
 *   own idle stop (the brain, `mac_idle_stop_minutes`) always comes first;
 *   the tick extends a session that still has credits behind it, and wakes a
 *   kept drive for a minute before NoMac's 30 days without use.
 *
 * The provider router (`createComputerProvider`, `computerProvider.ts`) is
 * the seam: every caller keeps one `CloudProvider`, and each call goes to
 * Agent 37 or here by the computer's id. A Linux-only action on a Mac is
 * refused with `mac_unsupported` and one sentence
 * (`CLOUD_MAC_UNSUPPORTED_SENTENCES`). NoMac's ids, labels and session reads
 * are in `macNomac.ts`; the template drives and the drive upkeep in
 * `macDrives.ts`.
 */

import type { AfterDeleteOptions } from "./computerDeleteAfter";
import { TIMED_WAKE_CAP_FREE, effectiveTimedWakeStreak } from "../cloudWake";
import { forgetAskStatement } from "./deleteAskRows";
import type { DeletePass } from "./deleteGate";
import { runWithConcurrency } from "./concurrency";
import {
  CLOUD_COMPUTER_UNAVAILABLE_SENTENCE,
  CLOUD_LAUNCH_JOIN_TTL_MS,
  CLOUD_MAC_DRIVE_GB_BYTES,
  CLOUD_MAC_SHAPE,
  CLOUD_MAC_VIEW_NOT_A_MAC_SENTENCE,
  CLOUD_MAC_VIEW_STARTING_SENTENCE,
  CLOUD_MAC_VIEW_STOPPED_SENTENCE,
  CLOUD_MAC_PERSON_STOPPING_SENTENCE,
  CLOUD_MAC_START_FAILED_SENTENCES,
  CLOUD_MAC_STATE_SENTENCES,
  CLOUD_MAC_UNSUPPORTED,
  CLOUD_MAC_UNSUPPORTED_SENTENCES,
  cloudMacDriveSavingSentence,
  type CloudComputerAction,
  type CloudExecResult,
  type CloudInstance,
  type CloudMacDriveReport,
  type CloudMacStartFailure,
  type CloudMacState,
  type CloudMacStateName,
  type CloudMacViewLink,
} from "./contract";
import { ACCOUNT_BLOCKED_MESSAGE, isCloudBlocked, sendOwnerAlert } from "./blocks";
import { macMode, macReaches } from "./macSwitch";
import { readCloudSettings } from "./settings";
import { MAC_MILLI_PER_MINUTE, cloudSizeFor, isMacRow, isMeteredStatus } from "./plans";
import { accountWithUnsettledPhones } from "./credits";
import { computersSigningIn } from "./computerSignIn";
import { computersInJobs } from "./jobs";
import { computersJoiningLaunches, failMacLaunchAtBootCap, macBootJoinCode } from "./launches";
import type { CloudWaitUntil } from "./analytics";
import { errorOf, nomacViewLink, phoneLabelFor, webhookEndReason, type NomacAnswer } from "./phoneNomac";
import { MAC_VERSION_SHAPE, clearUpkeepFor, handleUpkeepWebhook, stopUpkeepSession, templateDriveFor, upkeepClaimOf } from "./macDrives";
import {
  instanceIdOfMacLabel,
  isLiveSession,
  isoMs,
  looksLikeMacId,
  macCall,
  macLabelOf,
  macDeadlineOf,
  macSessionOf,
  macStateOfSession,
  readSession,
  waitTimeoutMs,
  type MacSession,
} from "./macNomac";
import {
  MAC_START_FAILED_WITHOUT_MARK_SQL,
  MAC_WAIT_DRIVE_SAVING,
  driveSaveOfSession,
  isLegacyDriveSavingMark,
  macDriveSavingOf,
  macWaitOf,
  macWaitOverStatement,
  macWaitStatement,
} from "./macWaits";
import { CloudProviderError, TRY_AGAIN_CODE, type CloudCreateInput } from "./provider";
import { syncComputerPrice } from "./adPrice";
import type { GravityEnv } from "./gravity";
import { PAID_RULES_SQL, SAVED_DELETE_CLAIM_STALE_MS, earnedLeftForLimits, extraActiveForLimits, includedMilliOf, logCloud, readSetting, reportCloudFailure, statusChangeStatements, statusGuard, withBotLink, withBotLinks, type CloudEnv, type ComputerRow, type StatusGuard } from "./store";
import { channelOfComputer, followAccountTrack } from "./updates";
import { sha256Hex } from "../../../worker-common/src/crypto";

/* ---- Numbers ---- */

/** The longest one session runs before the tick must extend it (and the most a start asks for). */
export const MAC_RUN_MINUTES = 240;
/** NoMac's spend cap per minute of the time limit: $0.90 an hour, so the time limit stops a Mac first. */
const MAC_SPEND_CAP_MICROS_PER_MINUTE = 15_000;
/** A start ADE holds itself (NoMac's line was full) gives up after this long. */
const MAC_OWN_QUEUE_MS = 60 * 60_000;
/** NoMac's shortest `queue_seconds`: it takes 300 to 3,600 and refuses a start that asks for less. */
const MAC_QUEUE_SECONDS_MIN = 300;
/** When DAEX gives up a start it holds: as its wait says (`cloud_macs`), else an hour from its queue's start. */
const macHoldEndsAt = (row: ComputerRow, now: number): number => macWaitOf(row)?.expiresAt ?? (row.mac_state_at ?? now) + MAC_OWN_QUEUE_MS;
/**
 * NoMac's line gets what is left of one hour since the start first queued (ADE's own hold included), and never less
 * than NoMac takes: a whole start waits 65 minutes at most, inside a Mac launch's join window
 * (`MAC_QUEUE_JOIN_GRACE_MS` and `CLOUD_LAUNCH_JOIN_TTL_MS`), never failed by the sweep of unjoined launches while it
 * still waits for a Mac.
 */
function macQueueSecondsLeft(row: ComputerRow, now: number): number {
  const left = row.mac_state === "queued" ? Math.min(MAC_OWN_QUEUE_MS, macHoldEndsAt(row, now) - now) : MAC_OWN_QUEUE_MS;
  return Math.max(MAC_QUEUE_SECONDS_MIN, Math.floor(left / 1000));
}
/**
 * A start's claim (`mac_start_token`, `<ms>.<uuid>`) keeps a held start's retries off this long: past what one start
 * takes (NoMac's calls end at 20 s), under the tick's minute, so one whose Worker was cut is tried at the next tick.
 */
export const MAC_START_CLAIM_MS = 45_000;
/**
 * The token of a start DAEX holds, `held:<the claim it came from>` (an older Worker wrote only `held`): no start under
 * way, so the next retry may take it at once. It never starts with a number, which is how every reader tells it from a claim.
 */
export const MAC_START_HELD = "held";
/** The tick extends a session whose time limit is this close. */
const MAC_EXTEND_WITHIN_MS = 20 * 60_000;
/** The most held starts one tick tries again. */
const MAC_RETRY_PER_TICK = 10;
/** NoMac's own idle stop: its longest (an hour). A brain gone silent leaves the Mac to it. */
const MAC_NOMAC_IDLE_SECONDS = 3_600;
/** A busy brain's use report (every 5 minutes) runs a command on its Mac at most this often: a missed one still leaves time inside NoMac's hour. */
const MAC_TOUCH_EVERY_MS = 25 * 60_000;
/** The boot job's own limit; it returns once the brain answers, usually in seconds. */
const MAC_BOOT_TIMEOUT_S = 600;

/** The Mac's one size (`plans.ts`). */
export const MAC_SIZE = cloudSizeFor("mac", CLOUD_MAC_SHAPE.cpu, CLOUD_MAC_SHAPE.memoryGb)!;

/* ---- Ids and rows ---- */

/**
 * A Mac's id, from its reservation's own pending id: a retried create of that
 * reservation names the same Mac, and a new reservation (a failed launch
 * started again keeps its request id) a new one, never a deleted row's.
 */
export async function macInstanceIdFor(pendingId: string): Promise<string> {
  return `mac${(await sha256Hex(`ade-cloud-mac:v2:${pendingId}`)).slice(0, 32)}`;
}

export { isMacRow };

/** Every action the server refuses on this computer (`CloudInstance.unsupported`). */
export function unsupportedActionsOf(row: Pick<ComputerRow, "provider">): CloudComputerAction[] {
  return isMacRow(row) ? [...CLOUD_MAC_UNSUPPORTED] : [];
}

export function macUnsupportedError(action: CloudComputerAction): CloudProviderError {
  return new CloudProviderError(CLOUD_MAC_UNSUPPORTED_SENTENCES[action], "mac_unsupported", 409);
}

/** The computer's `status` for a Mac state: the words every app already reads. */
export function macStatusOf(state: CloudMacStateName): string {
  if (state === "running") return "running";
  if (state === "queued" || state === "starting") return "starting";
  return "stopped";
}

function providerFailure(event: string, answer: NomacAnswer, meta: Record<string, unknown>): CloudProviderError {
  const { code } = errorOf(answer);
  reportCloudFailure(`cloud.mac_${event}`, { ...meta, status: answer.status, code }, "cloud-mac");
  return new CloudProviderError(CLOUD_MAC_START_FAILED_SENTENCES.unavailable, "mac_busy", 503);
}

/* ---- The row's Mac columns ---- */

const NO_PERSON_STOPS: ReadonlySet<string> = new Set();

/**
 * The Macs among `rows` that save their drive after the person's own stop: a
 * `stop` logged with the reason `user` since this save began (`mac_state_at`;
 * `stopMac` writes both in one batch). Work ending, an idle stop or a stop
 * from before this save never match, so "You stopped the Mac" shows only
 * after the person's own. A person's Sleep on a Mac is a stop too (a Mac has
 * no sleep: its status goes to stopped, logged as `stop`), so it says the same,
 * on purpose. One indexed read for each Mac saving its drive right now, none
 * otherwise: a stop's save lasts seconds to a few minutes.
 */
export async function macsStoppedByPerson(env: CloudEnv, rows: readonly ComputerRow[]): Promise<ReadonlySet<string>> {
  const saving = rows.filter((row) => isMacRow(row) && row.mac_state === "stopping" && row.mac_state_at != null);
  if (!saving.length) return NO_PERSON_STOPS;
  const found = await Promise.all(saving.map((row) => env.DB
    .prepare("select 1 as hit from cloud_power_log where instance_id = ? and action = 'stop' and reason = 'user' and created_at >= ? limit 1")
    .bind(row.instance_id, row.mac_state_at)
    .first<{ hit: number }>()));
  return new Set(saving.filter((_, index) => found[index] != null).map((row) => row.instance_id));
}

export type MacRow = ComputerRow;

export function macMetadataOf(row: Pick<ComputerRow, "mac_metadata_json">): Record<string, string> {
  try {
    const parsed = row.mac_metadata_json ? JSON.parse(row.mac_metadata_json) as unknown : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

/** What `macLiveDrive` reads of a row. */
export type MacLiveDriveRow = Pick<ComputerRow, "mac_state" | "mac_session_id" | "mac_drive_live_used_bytes" | "mac_drive_live_total_bytes" | "mac_drive_live_at" | "mac_drive_live_session">;

/**
 * The drive as this run's brain last reported it, or null: only while the
 * Mac runs, and only from the session it runs now. A number from an earlier
 * run (the session changed, or none runs) is never shown as live; the saved
 * number (`drive.usedGb`) stands for a stopped Mac.
 */
export function macLiveDrive(row: Partial<MacLiveDriveRow>): (CloudMacDriveReport & { at: number }) | null {
  if (row.mac_state !== "running" || !row.mac_session_id || row.mac_drive_live_session !== row.mac_session_id) return null;
  const used = row.mac_drive_live_used_bytes;
  const total = row.mac_drive_live_total_bytes;
  const at = row.mac_drive_live_at;
  if (used == null || total == null || at == null || !(total > 0)) return null;
  return { usedBytes: used, totalBytes: total, at };
}

/**
 * Keeps a Mac's drive from its brain's report, only when the session the
 * brain runs in (`ADE_CLOUD_MAC_SESSION`) is the Mac's session now: a past
 * run's report that comes late keeps nothing. `macLiveDrive` reads it only
 * from that session, and only once it runs; a brain's first report can come
 * before the tick marks the Mac running, so a starting Mac's report counts.
 */
export async function recordMacLiveDrive(env: Pick<CloudEnv, "DB">, instanceId: string, drive: CloudMacDriveReport & { session: string }, now: number): Promise<void> {
  await env.DB.prepare(`
    update cloud_computers set mac_drive_live_used_bytes = ?, mac_drive_live_total_bytes = ?, mac_drive_live_at = ?, mac_drive_live_session = mac_session_id
    where instance_id = ? and provider = 'nomac' and mac_session_id = ? and deleted_at is null
  `).bind(drive.usedBytes, drive.totalBytes, now, instanceId, drive.session).run();
}

/** What `macStateForClient` reads of a row. */
export type MacFactsRow = Pick<ComputerRow, "provider" | "mac_state" | "mac_state_at" | "mac_start_failed" | "mac_drive_used_bytes" | "mac_drive_saved_at" | "status_changed_at"> & Partial<MacLiveDriveRow & Pick<ComputerRow, "mac_wait">>;

/**
 * The Mac's state for clients (`CloudInstance.mac`). `personStopped`: its stop
 * was the person's own Stop now (`macsStoppedByPerson`), so a saving Mac says so.
 * A start that waits for the drive's last save (`macDriveSavingOf`) says
 * that instead of the queue's or the start's sentence.
 */
export function macStateForClient(row: MacFactsRow, personStopped = false, now = Date.now()): CloudMacState {
  const state = (row.mac_state as CloudMacStateName | null) ?? "stopped";
  const failed = row.mac_start_failed as CloudMacStartFailure | null;
  const failedSentence = failed && Object.hasOwn(CLOUD_MAC_START_FAILED_SENTENCES, failed) ? CLOUD_MAC_START_FAILED_SENTENCES[failed] : null;
  const driveSaving = macDriveSavingOf(row, now);
  const live = macLiveDrive(row);
  return {
    state,
    since: row.mac_state_at ?? row.status_changed_at,
    message: state === "stopped" && failedSentence ? failedSentence
      : state === "stopping" && personStopped ? CLOUD_MAC_PERSON_STOPPING_SENTENCE
      : driveSaving ? cloudMacDriveSavingSentence(driveSaving.secondsLeft)
      : CLOUD_MAC_STATE_SENTENCES[state],
    ...(state === "stopped" && failedSentence && failed ? { startFailed: true, failure: failed } : {}),
    drive: {
      sizeGb: CLOUD_MAC_SHAPE.driveGb,
      // To the hundredth: a client rounds again for its line, and 16.46 rounded to 16.5 first would read 17 where `df` reads 16.
      usedGb: row.mac_drive_used_bytes == null ? null : Math.round((row.mac_drive_used_bytes / CLOUD_MAC_DRIVE_GB_BYTES) * 100) / 100,
      savedAt: row.mac_drive_saved_at ?? null,
      ...(live ? { live } : {}),
    },
  };
}

/** The row as a `CloudInstance`, as the rest of the server reads any computer. */
export function macInstanceOf(row: Pick<ComputerRow, "instance_id" | "name" | "status" | "created_at" | "mac_metadata_json">): CloudInstance {
  return {
    id: row.instance_id,
    name: row.name,
    status: row.status,
    template: null,
    type: "mac",
    region: null,
    resources: { cpu: CLOUD_MAC_SHAPE.cpu, memory: CLOUD_MAC_SHAPE.memoryGb, disk: CLOUD_MAC_SHAPE.driveGb },
    url: null,
    pastDue: false,
    created: Math.floor(row.created_at / 1000),
    statusReason: null,
    metadata: macMetadataOf(row),
    autoSleep: false,
    idleTimeoutSeconds: null,
    publicPorts: [],
  };
}

/**
 * A Mac the switch doesn't reach, as a client sees it (`routes.ts`): a plain
 * stopped computer with its lane facts and nothing of the Mac (no type, size,
 * `os` or `mac`), whose wake, start and send answer
 * `CLOUD_COMPUTER_UNAVAILABLE_SENTENCE`. Its drive stays under the cleanup clock.
 */
export function hiddenMacInstance(row: ComputerRow): CloudInstance {
  return {
    ...macInstanceOf(row),
    status: "stopped",
    type: null,
    resources: null,
    statusReason: { code: "computer_unavailable", message: CLOUD_COMPUTER_UNAVAILABLE_SENTENCE },
  };
}

/** The refusal of every wake of a hidden Mac. */
export function macUnavailableError(): CloudProviderError {
  return new CloudProviderError(CLOUD_COMPUTER_UNAVAILABLE_SENTENCE, "computer_unavailable", 409);
}

/** SQL: DAEX has not asked NoMac to stop the session the row has (`stopMac` marks it before it asks). */
const MAC_STOP_NOT_ASKED_SQL = "mac_stopped_session_id is not mac_session_id";

/** The session's own row (the cost report): times only filled once, billed time and cost only grow. */
function macSessionRecordStatement(env: CloudEnv, row: Pick<ComputerRow, "user_id">, session: MacSession, now: number, macId: string): D1PreparedStatement {
  const readyAt = isoMs(session.ready_at);
  const endedAt = isLiveSession(session) ? null : (isoMs(session.shutdown_at) ?? now);
  const billedSeconds = Math.max(0, Math.round(Number(session.cost?.billed_seconds ?? 0)));
  const costMicros = Math.max(0, Math.round(Number(session.cost?.accrued_microunits ?? 0)));
  return env.DB.prepare(`
    insert into cloud_mac_sessions (session_id, instance_id, user_id, created_at, ready_at, ended_at, end_reason, billed_seconds, cost_micros)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (session_id) do update set ready_at = coalesce(cloud_mac_sessions.ready_at, excluded.ready_at),
      ended_at = coalesce(cloud_mac_sessions.ended_at, excluded.ended_at), end_reason = coalesce(excluded.end_reason, cloud_mac_sessions.end_reason),
      billed_seconds = max(cloud_mac_sessions.billed_seconds, excluded.billed_seconds), cost_micros = max(cloud_mac_sessions.cost_micros, excluded.cost_micros)
  `).bind(session.id, macId, row.user_id, isoMs(session.created_at) ?? now, readyAt, endedAt, session.end_reason ?? session.failure_code ?? null, billedSeconds, costMicros);
}

/**
 * Writes what a session says: the Mac columns, the session's own row (for the
 * cost report), and the computer's status with its meter (`statusChangeStatements`).
 * Safe to run twice and out of order: a session that isn't the row's current
 * one only settles its own record, never the computer.
 *
 * `row` can be older than the database (a webhook, the tick, a stop and a
 * client's read may all run at once), so two rules hold in the writes
 * themselves. An end lands only while the status and the meter are as `row`
 * read them, its session kept otherwise: the next read ends it then, and no
 * meter stays open on a Mac with no session. A session DAEX asked to stop
 * (`mac_stopped_session_id`) never moves its Mac forward again.
 */
export function macObservedStatements(env: CloudEnv, row: ComputerRow, session: MacSession | null, now: number, reason: string, macId = row.instance_id): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  if (session) {
    statements.push(macSessionRecordStatement(env, row, session, now, macId));
    // An older session (a stop's late news, a retried webhook): its record only.
    if (row.mac_session_id !== session.id) return statements;
  } else if (row.mac_session_id != null) {
    // NoMac has no such session: it is over.
  }
  const { state, failed } = macStateOfSession(session);
  // A start ADE holds itself (no session yet) stays queued until the tick tries it again.
  if (!session && row.mac_state === "queued" && row.mac_session_id == null) return statements;
  const ended = !session || !isLiveSession(session);
  const driveUsed = session?.drive?.used_bytes ?? null;
  const forward = !ended && state !== "stopping";
  const notStopped: StatusGuard | undefined = forward
    ? { sql: `exists (select 1 from cloud_computers where instance_id = ? and mac_session_id = ? and ${MAC_STOP_NOT_ASKED_SQL})`, binds: [row.instance_id, session!.id] }
    : undefined;
  const lands: StatusGuard = ended ? statusGuard(row) : notStopped ?? { sql: "1", binds: [] };
  // The status and the meter follow only this session's own write: an older session's end never stops a newer start.
  const ofSession: StatusGuard = notStopped ?? (ended
    ? { sql: "exists (select 1 from cloud_computers where instance_id = ? and mac_session_id is null and mac_state = 'stopped')", binds: [row.instance_id] }
    : { sql: "exists (select 1 from cloud_computers where instance_id = ? and mac_session_id = ?)", binds: [row.instance_id, session!.id] });
  // A new session that waits for its drive's last save says so (`macStateForClient`); any other live one waits no more.
  const saving = !ended && (state === "queued" || state === "starting") ? driveSaveOfSession(session, now) : null;
  if (row.mac_state !== state || ended) {
    // A session DAEX stopped itself (`stopMac` marks it, read here in the same write) ended because DAEX asked:
    // never a failed start, whatever NoMac says of it. A failure DAEX wrote itself (the boot cap's) stays; an older
    // Worker's mark of a wait for the drive's save never does. A wait ends with its state (`macWaitOf`).
    statements.push(env.DB.prepare(`
      update cloud_computers set mac_state = ?, mac_state_at = case when coalesce(mac_state, '') = ? then mac_state_at else ? end,
        mac_start_failed = case when not ? then null when coalesce(mac_stopped_session_id, '') = ? then ${MAC_START_FAILED_WITHOUT_MARK_SQL} else coalesce(?, ${MAC_START_FAILED_WITHOUT_MARK_SQL}) end,
        mac_session_id = case when ? then null else mac_session_id end,
        mac_last_session_at = case when ? then ? else mac_last_session_at end,
        mac_hard_deadline_at = case when ? then null else mac_hard_deadline_at end,
        mac_drive_used_bytes = coalesce(?, mac_drive_used_bytes)
      where instance_id = ? and coalesce(mac_session_id, '') = ? and ${lands.sql}
    `).bind(state, state, now, ended ? 1 : 0, row.mac_session_id ?? "", ended ? failed : null, ended ? 1 : 0, ended ? 1 : 0, now, ended ? 1 : 0, driveUsed, row.instance_id, row.mac_session_id ?? "", ...lands.binds));
    if (state === "queued" || state === "starting") {
      const same = startsSession(row.instance_id, session!.id, state);
      statements.push(saving
        ? macWaitStatement(env, row.instance_id, { reason: MAC_WAIT_DRIVE_SAVING, savingUntil: saving.until }, now, same)
        : macWaitOverStatement(env, row.instance_id, now, same));
      row.mac_state_at = now;
      row.mac_wait = saving ? { since: now, reason: MAC_WAIT_DRIVE_SAVING, savingUntil: saving.until, expiresAt: null } : null;
    }
  } else if (state === "queued" || state === "starting") {
    // The wait came, moved or ended in the same state. A row read without its wait (`mac_wait` undefined) writes it again.
    const wait = macWaitOf(row);
    if (saving ? wait?.reason !== MAC_WAIT_DRIVE_SAVING || wait.savingUntil !== saving.until || wait.expiresAt != null : wait != null || row.mac_wait === undefined) {
      const same = startsSession(row.instance_id, session!.id, state);
      statements.push(saving
        ? macWaitStatement(env, row.instance_id, { reason: MAC_WAIT_DRIVE_SAVING, savingUntil: saving.until }, now, same)
        : macWaitOverStatement(env, row.instance_id, now, same));
      row.mac_wait = saving && row.mac_state_at != null ? { since: row.mac_state_at, reason: MAC_WAIT_DRIVE_SAVING, savingUntil: saving.until, expiresAt: null } : null;
    }
    // An older Worker's mark goes: `cloud_macs` says it now.
    if (isLegacyDriveSavingMark(row.mac_start_failed)) {
      statements.push(env.DB.prepare(`update cloud_computers set mac_start_failed = ${MAC_START_FAILED_WITHOUT_MARK_SQL} where instance_id = ? and mac_session_id = ?`)
        .bind(row.instance_id, row.mac_session_id));
      row.mac_start_failed = null;
    }
  }
  // Use the observed deadline on the very same tick, including the first ready
  // observation. A read begun before an extension cannot overwrite its result.
  const deadline = macDeadlineOf(session);
  if (!ended && deadline != null && deadline !== row.mac_hard_deadline_at) {
    statements.push(env.DB.prepare(`update cloud_computers set mac_hard_deadline_at = ?
      where instance_id = ? and mac_session_id = ? and mac_hard_deadline_at is ?`)
      .bind(deadline, row.instance_id, row.mac_session_id, row.mac_hard_deadline_at ?? null));
    row.mac_hard_deadline_at = deadline;
  }
  // Ready: a Mac launch's longer join window (it covered NoMac's line) shrinks to a Linux computer's from now,
  // so a Mac that runs and never joins isn't kept awake as "joining" for the hour it no longer needs.
  if (state === "running" && row.mac_state !== "running") {
    statements.push(env.DB.prepare(`update cloud_launches set join_expires_at = min(join_expires_at, ?) where instance_id = ? and state in ('joining', 'needs_approval') and join_expires_at is not null and ${ofSession.sql}`)
      .bind(now + CLOUD_LAUNCH_JOIN_TTL_MS, macId, ...ofSession.binds));
  }
  // A session NoMac ended itself is billed to its own end, not to when DAEX heard of it (a late webhook or tick).
  const endedAt = ended && session ? isoMs(session.shutdown_at) : null;
  // Never before its stretch began, nor after now: in a free window (`free_wake_started_at`) the meter waits at the
  // window's end, a year ahead for a Mac that owes its delete.
  const at = endedAt != null ? Math.min(now, Math.max(endedAt, row.free_wake_started_at ?? row.awake_since ?? 0)) : now;
  statements.push(...statusChangeStatements(env, row, macStatusOf(state), at, reason, ofSession));
  row.mac_state = state;
  if (ended) row.mac_session_id = null;
  return statements;
}

/** The row still starts this session, in this state, and hasn't been asked to stop: what a wait of it is written under. */
const startsSession = (instanceId: string, sessionId: string, state: CloudMacStateName): StatusGuard => ({
  sql: `exists (select 1 from cloud_computers where instance_id = ? and mac_session_id = ? and mac_state = ? and ${MAC_STOP_NOT_ASKED_SQL})`,
  binds: [instanceId, sessionId, state],
});

/**
 * `mac.ready` from the session NoMac delivered (signed, as sent), with no read: NoMac's own read takes seconds
 * just as a Mac turns ready (`MAC_SESSION_READ_CLIENT_MS`), longer than NoMac waits for the webhook's answer.
 * Only forward: one guarded write moves the row, and only while it still starts this session (not stopped or asked
 * to stop, deleted or held for its delete), so a late or repeated `mac.ready` changes nothing. The status change and its
 * meter go only where that write landed (`onlyIf`), in the same batch, from now: the tick's start time, only
 * earlier. The first statement's change count says whether it moved. Empty for a row that isn't starting.
 */
function macReadyStatements(env: CloudEnv, row: ComputerRow, session: MacSession, now: number, reason: string): D1PreparedStatement[] {
  if (row.status !== "starting" || row.awake_since != null || row.mac_session_id !== session.id) return [];
  const id = row.instance_id;
  const live = `mac_session_id = ? and deleted_at is null and mac_delete_after_save_at is null and ${MAC_STOP_NOT_ASKED_SQL}`;
  const moved: StatusGuard = { sql: `exists (select 1 from cloud_computers where instance_id = ? and ${live} and mac_state = 'running' and status = 'starting')`, binds: [id, session.id] };
  return [
    // The wait for the drive's save is over with its state, and the time limit NoMac counts from ready is known (a delivery without one
    // leaves the start's own estimate, which the tick's read puts right).
    env.DB.prepare(`update cloud_computers set mac_state = 'running', mac_state_at = ?, mac_drive_used_bytes = coalesce(?, mac_drive_used_bytes),
        mac_start_failed = ${MAC_START_FAILED_WITHOUT_MARK_SQL}, mac_hard_deadline_at = coalesce(?, mac_hard_deadline_at)
      where instance_id = ? and ${live} and mac_state in ('queued', 'starting') and status = 'starting' and awake_since is null`)
      .bind(now, session.drive?.used_bytes ?? null, macDeadlineOf(session), id, session.id),
    // As `macObservedStatements` does at ready: the launch's join window shrinks to a Linux computer's.
    env.DB.prepare(`update cloud_launches set join_expires_at = min(join_expires_at, ?) where instance_id = ? and state in ('joining', 'needs_approval') and join_expires_at is not null and ${moved.sql}`)
      .bind(now + CLOUD_LAUNCH_JOIN_TTL_MS, id, ...moved.binds),
    ...statusChangeStatements(env, { ...row }, "running", now, reason, moved),
    macSessionRecordStatement(env, row, session, now, id),
  ];
}

/**
 * The whole Mac minutes the account's credits buy now: the plan's and the
 * earned ones left, at 500 a minute; with extra credits on, a full run.
 * For an Upstream computer, its separate monthly Upstream credits count too.
 */
export async function macCreditMinutesLeft(env: CloudEnv, userId: string, now: number, upstream = false): Promise<number> {
  const { account, liveUsedMilli, upstreamCredits } = await accountWithUnsettledPhones(env, userId, now);
  if (!account || liveUsedMilli == null) return 0;
  if (extraActiveForLimits(account)) return MAC_RUN_MINUTES;
  const left = Math.max(0, includedMilliOf(account) - liveUsedMilli)
    + earnedLeftForLimits(account, liveUsedMilli)
    + (upstream ? (upstreamCredits?.leftMilli ?? 0) : 0);
  return Math.floor(left / MAC_MILLI_PER_MINUTE);
}

/* ---- Start, stop, delete ---- */

/** The session limits for a start: what the account's credits allow, at most `MAC_RUN_MINUTES`. */
function limitsFor(minutes: number) {
  return {
    max_duration_seconds: minutes * 60,
    // NoMac's longest. DAEX's own idle stop (the brain's, 5 minutes) comes first; while the brain is busy it
    // reports use and `touchMac` runs a command, which is what NoMac's idle clock counts. This is the backstop.
    idle_timeout_seconds: Math.min(minutes * 60, MAC_NOMAC_IDLE_SECONDS),
    spend_cap_microunits: String(minutes * MAC_SPEND_CAP_MICROS_PER_MINUTE),
  };
}

/**
 * Starts a Mac for the row on its drive (its first: a copy of the channel's
 * template drive). NoMac's line full or at its Mac limit: the start is held
 * by DAEX (`mac_state = 'queued'`, no session) and the tick tries again, so
 * the person sees the queue, never an error. Answers the computer's status.
 *
 * Each start claims the row with a fresh `mac_start_token` and writes only
 * while it still holds it: a stop meanwhile (`stopMac` clears the token) wins,
 * and a session NoMac made for the lost start is stopped at once. `retry`
 * (the tick's held start) claims only a row still queued, so a stop between
 * the tick's read and its start is never undone, and only while no other
 * start of it is under way (`MAC_START_CLAIM_MS`): the tick and a
 * `drive.saved` at once ask NoMac once. The token is also the
 * start's idempotency key: a start after a stop is a new start at NoMac, even
 * while the old session is still shutting down.
 */
/** `reason`: who asked (a person's start, an exec, a chat message), for the power log; without one, the action's own word. */
export async function startMac(env: CloudEnv, row: ComputerRow, now: number, macId = row.instance_id, { retry = false, reason }: { retry?: boolean; reason?: string } = {}): Promise<string> {
  if (await isCloudBlocked(env, row.user_id)) {
    throw new CloudProviderError(ACCOUNT_BLOCKED_MESSAGE, "account_blocked", 403);
  }
  if (row.mac_session_id && !retry) {
    const current = await readSession(env, row.mac_session_id);
    if (current !== "unreadable" && current && isLiveSession(current) && current.state !== "stopping") {
      // A stop asked before that never reached NoMac: this start is the newer word, so the tick doesn't ask it again.
      // Only one the row had when this start read it: a stop asked while NoMac answered is newer, and it holds.
      const wanted = row.mac_stopped_session_id === current.id
        ? [env.DB.prepare("update cloud_computers set mac_stopped_session_id = null where instance_id = ? and mac_stopped_session_id = ?").bind(row.instance_id, current.id)]
        : [];
      await env.DB.batch([...wanted, ...macObservedStatements(env, row, current, now, reason ?? "start_reused", macId)]);
      // The caller writes this answer, so it is the row's own: never `running` for a Mac being stopped.
      const kept = await env.DB.prepare("select status from cloud_computers where instance_id = ?").bind(row.instance_id).first<{ status: string }>();
      return kept?.status ?? "stopped";
    }
  }
  const token = `${now}.${crypto.randomUUID()}`;
  const claimed = await env.DB.prepare(`update cloud_computers set mac_start_token = ? where instance_id = ? and deleted_at is null and mac_delete_after_save_at is null and (idle_deleting_at is null or idle_deleting_at < ?)${retry ? " and mac_state = 'queued' and mac_session_id is null and coalesce(cast(mac_start_token as integer), 0) <= ?" : ""}`)
    .bind(token, row.instance_id, now - SAVED_DELETE_CLAIM_STALE_MS, ...(retry ? [now - MAC_START_CLAIM_MS] : [])).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return retry ? "stopped" : macStatusOf((row.mac_state as CloudMacStateName | null) ?? "stopped");
  row.mac_start_token = token;
  const [creditMinutes, template] = await Promise.all([
    macCreditMinutesLeft(env, row.user_id, now, Boolean(row.upstream)),
    templateDriveFor(env, row),
  ]);
  const minutes = Math.min(MAC_RUN_MINUTES, creditMinutes);
  if (minutes < 1) throw new CloudProviderError("You're out of DAEX Cloud credits for this period.", "out_of_hours", 402);
  // DAEX's own drive upkeep never makes a person wait: its session is stopped now, and NoMac starts the person's
  // Mac from its save. Only an upkeep start still in flight holds the start, for a minute (the tick tries again).
  if (await clearUpkeepFor(env, row.instance_id, now) === "hold") return holdStart(env, row, now, "upkeep_starting", reason);
  if (!template) {
    reportCloudFailure("cloud.mac_start_refused_no_template", { instanceId: macId }, "cloud-mac");
    throw new CloudProviderError("DAEX Cloud can't start a Mac right now. Try again soon.", "template_unset", 503);
  }
  const label = row.mac_label ?? macLabelOf(env, macId);
  const answer = await macCall(env, "POST", "/mac/sessions", {
    label,
    reuse: true,
    require_drive: true,
    queue_seconds: macQueueSecondsLeft(row, now),
    access: { drive_from: template },
    limits: limitsFor(minutes),
  }, `ade-mac-${macId}-${token}`);
  const session = macSessionOf(answer.body?.session);
  const { code } = errorOf(answer);
  if (answer.status < 300 && session) {
    // `reuse` handed back an upkeep session that started meanwhile: it is not the person's Mac. It is stopped (when
    // DAEX knows it is upkeep's) and the start is held, so the tick's next start gets a Mac of the person's own.
    if (answer.body?.reused === true) {
      const upkeep = await upkeepClaimOf(env, row.instance_id, session.id, now);
      if (upkeep) {
        if (upkeep === "session") await stopUpkeepSession(env, session.id);
        return holdStart(env, row, now, "upkeep_reused", reason);
      }
    }
    const deadline = macDeadlineOf(session) ?? now + minutes * 60_000;
    const taken = await env.DB.prepare(`update cloud_computers set mac_session_id = ?, mac_label = ?, mac_start_failed = null,
      mac_boot_failures = case when mac_booted_session is ? then mac_boot_failures else 0 end,
      mac_hard_deadline_at = ? where instance_id = ? and mac_start_token = ?`).bind(session.id, label, session.id, deadline, row.instance_id, token).run();
    if ((taken.meta?.changes ?? 0) !== 1) {
      // The start lost its claim while NoMac answered. A stop or a delete took it (no token left): the session it
      // made is stopped, never billed. Another start took it (a double tap, the tick's retry): that start asks
      // with the same label and `reuse`, so it adopts this session; the orphan sweep stops it if that start fails.
      // Once the row has a different session, nothing will adopt this one: it is stopped too.
      const holder = await env.DB.prepare("select mac_start_token, mac_session_id, deleted_at from cloud_computers where instance_id = ?")
        .bind(row.instance_id).first<{ mac_start_token: string | null; mac_session_id: string | null; deleted_at: number | null }>();
      if (holder && holder.deleted_at == null && holder.mac_start_token && (holder.mac_session_id == null || holder.mac_session_id === session.id)) {
        logCloud("cloud.mac_start_handed_over", { instanceId: macId });
        return "starting";
      }
      await macCall(env, "DELETE", `/mac/sessions/${encodeURIComponent(session.id)}?confirm=true`);
      logCloud("cloud.mac_start_overtaken", { instanceId: macId });
      return holder?.mac_session_id ? "starting" : "stopped";
    }
    row.mac_session_id = session.id;
    row.mac_label = label;
    row.mac_hard_deadline_at = deadline;
    await env.DB.batch(macObservedStatements(env, row, session, now, reason ?? "start", macId));
    logCloud("cloud.mac_started", { instanceId: macId, state: session.state, reused: answer.body?.reused === true });
    return macStatusOf(macStateOfSession(session).state);
  }
  // NoMac's line is full, or the account runs its most Macs: DAEX holds the start and the person sees the queue.
  // The drive's last save still runs (`drive_saving`, or its upload holds the label): held too, and the person
  // sees "Finishing saving your Mac's drive…" (`cloud_macs`) instead of the queue.
  if (code === "queue_full" || code === "session_limit_reached" || code === "capacity_unavailable" || code === "drive_saving" || code === "label_busy" || answer.status === 429) {
    return holdStart(env, row, now, code ?? `http_${answer.status}`, reason);
  }
  if (code === "insufficient_credit" || answer.status === 402) {
    await sendOwnerAlert(env, {
      key: `nomac_mac_credit:${new Date(now).toISOString().slice(0, 10)}`,
      kind: "nomac_credit_low",
      userId: null,
      subject: "DAEX Cloud: NoMac refused a Mac for credit",
      reason: "NoMac refused to start a DAEX Cloud Mac because its prepaid credit is gone. Add credit at nomac.app.",
    }, now);
  }
  throw providerFailure("start_failed", answer, { instanceId: macId });
}

/** A start DAEX holds (`mac_state = 'queued'`, status `starting`, unbilled) and the tick tries again; only while its start still holds the row. */
async function holdStart(env: CloudEnv, row: ComputerRow, now: number, why: string, reason = "start_held"): Promise<string> {
  const wait = why === "drive_saving" || why === "label_busy" ? MAC_WAIT_DRIVE_SAVING : why;
  const since = row.mac_state === "queued" ? row.mac_state_at ?? now : now;
  // Per-call held token (starts with "held:", so `cast(mac_start_token as integer)` stays 0 for retries):
  // a superseded start whose Statement 0 affected 0 rows never passes `landed` against a newer start's hold.
  const heldToken = `${MAC_START_HELD}:${row.mac_start_token ?? crypto.randomUUID()}`;
  const landed: StatusGuard = { sql: "exists (select 1 from cloud_computers where instance_id = ? and mac_start_token = ? and mac_state = 'queued')", binds: [row.instance_id, heldToken] };
  // One batch: a stop between the hold and its status would leave the Mac starting with nothing that starts it.
  const starting = { ...row };
  const [held] = await env.DB.batch([
    env.DB.prepare(`update cloud_computers set mac_state = 'queued', mac_state_at = case when mac_state = 'queued' then coalesce(mac_state_at, ?) else ? end,
      mac_session_id = null, mac_start_failed = null, mac_start_token = ? where instance_id = ? and mac_start_token is ?`).bind(now, now, heldToken, row.instance_id, row.mac_start_token ?? null),
    macWaitStatement(env, row.instance_id, { reason: wait, holdMs: MAC_OWN_QUEUE_MS }, now, landed),
    ...statusChangeStatements(env, starting, "starting", now, reason, landed),
  ]);
  if ((held?.meta?.changes ?? 0) !== 1) return "stopped";
  Object.assign(row, starting, {
    mac_start_token: heldToken, mac_start_failed: null, mac_state: "queued", mac_state_at: since, mac_session_id: null,
    mac_wait: { since, reason: wait, savingUntil: null, expiresAt: since + MAC_OWN_QUEUE_MS },
  });
  logCloud("cloud.mac_start_held", { instanceId: row.instance_id, code: why });
  return "starting";
}

/** Stops the Mac it has now (its drive is saved as it goes). A Mac already gone is stopped. */
export async function stopMac(env: CloudEnv, row: ComputerRow, now: number, reason: string): Promise<string> {
  // First: a start in flight loses its claim and stops the session it gets (`startMac`). The session is read in the
  // same statement: a start that wrote its session after the caller read the row is stopped too, and none can
  // write one after it (the write needs the token).
  // The session it stops is marked as DAEX's own stop in the same write: its end is then never read as a failed start
  // (`macObservedStatements`), whenever NoMac reports it.
  // The mark it replaces is read in the same batch, so a stop NoMac refuses can put it back.
  // From this write on, nothing moves the Mac forward (`MAC_STOP_NOT_ASKED_SQL`). `mac_state` waits for NoMac's answer:
  // `stopping` before it would let a delete take a Mac whose stop failed for a stopped one (`macStoppedForDelete`).
  const [before, marked] = await env.DB.batch<ComputerRow>([
    env.DB.prepare("select mac_stopped_session_id from cloud_computers where instance_id = ?").bind(row.instance_id),
    env.DB.prepare(`update cloud_computers set mac_start_token = null, mac_stopped_session_id = coalesce(mac_session_id, mac_stopped_session_id)
      where instance_id = ? returning *`).bind(row.instance_id),
  ]);
  const priorMark = before?.results?.[0]?.mac_stopped_session_id ?? null;
  // The status and the meter too: the caller may have read the row before a start or a `mac.ready`.
  Object.assign(row, marked?.results?.[0], { mac_start_token: null });
  if (!row.mac_session_id) {
    // A start ADE was still holding: it is called off.
    if (row.mac_state === "queued") {
      await env.DB.batch([
        env.DB.prepare(`update cloud_computers set mac_state = 'stopped', mac_state_at = ?, mac_start_failed = ${MAC_START_FAILED_WITHOUT_MARK_SQL}
          where instance_id = ? and mac_session_id is null and mac_state = 'queued' and mac_start_token is null`).bind(now, row.instance_id),
        // A start asked after this stop has its token on the row by now, and is left alone.
        ...statusChangeStatements(env, row, "stopped", now, reason,
          { sql: "exists (select 1 from cloud_computers where instance_id = ? and mac_session_id is null and mac_state = 'stopped' and mac_start_token is null)", binds: [row.instance_id] }),
      ]);
      row.mac_state = "stopped";
    }
    return "stopped";
  }
  const sessionId = row.mac_session_id;
  // `confirm`: a stop ADE decided wins over a command another key sent in the last minutes.
  const answer = await macCall(env, "DELETE", `/mac/sessions/${encodeURIComponent(sessionId)}?confirm=true`);
  const failed = answer.status >= 400 && answer.status !== 404 && answer.status !== 410;
  // A 5xx or no answer may have stopped it: a short read says. Unread, the mark stays, and the tick asks the stop of a
  // Mac that never got ready again (`syncMac`).
  const unsure = failed && answer.status >= 500 ? await readSession(env, sessionId, { timeoutMs: MAC_WEBHOOK_READ_MS }) : null;
  const runsOn = failed && (answer.status < 500 || (unsure !== "unreadable" && unsure != null && isLiveSession(unsure) && unsure.state !== "stopping"));
  if (runsOn) {
    // The session runs on, so its end is its own again (a failed start reads as one).
    await env.DB.prepare("update cloud_computers set mac_stopped_session_id = ? where instance_id = ? and mac_stopped_session_id = ?")
      .bind(priorMark, row.instance_id, sessionId).run();
  }
  if (runsOn || unsure === "unreadable") throw new CloudProviderError(CLOUD_MAC_STATE_SENTENCES.stopping, TRY_AGAIN_CODE, 503);
  // NoMac's answer to the stop carries the session: read again only when it doesn't (a 404, a 5xx-shaped success).
  const answered = macSessionOf(answer.body?.session);
  const after = answered?.id === sessionId ? answered : failed ? unsure : await readSession(env, sessionId);
  // A stop NoMac took is under way, whatever state its answer still shows.
  const session = after === "unreadable" ? { id: sessionId, state: "stopping" } : after && isLiveSession(after) ? { ...after, state: "stopping" } : after;
  // Billing stops at the stop ADE asked for: the meter closes now, whatever NoMac's shutdown takes.
  // The row is read again first: while NoMac answered, the tick may have moved the meter's start or the status, and a
  // write from the older row would close nothing.
  for (let attempt = 0; attempt < MAC_STOP_SETTLE_ATTEMPTS; attempt += 1) {
    const fresh = await env.DB.prepare("select * from cloud_computers where instance_id = ?").bind(row.instance_id).first<ComputerRow>();
    // Its end was written meanwhile (`mac.ended`, the tick), its meter with it.
    if (!fresh || fresh.mac_session_id !== sessionId) return "stopped";
    Object.assign(row, fresh);
    const asRead = statusGuard(row);
    const [landed] = await env.DB.batch([
      env.DB.prepare(`select 1 as hit where ${asRead.sql}`).bind(...asRead.binds),
      ...macObservedStatements(env, row, session, now, reason),
    ]);
    if (landed?.results?.length) return "stopped";
  }
  // Stopped at NoMac with its session still on the row: the tick ends it and closes the meter.
  reportCloudFailure("cloud.mac_stop_unsettled", { instanceId: row.instance_id }, "cloud-mac");
  return "stopped";
}
/** How often a stop writes its end again when the row moved under it; the tick has it after that. */
const MAC_STOP_SETTLE_ATTEMPTS = 4;

/** What a Mac's delete says while NoMac can't delete it yet, by why. */
export const MAC_DELETE_WAIT_SENTENCES = {
  shutting_down: "The Mac is still shutting down. Try again in a minute.",
  saving: "The Mac is still saving its drive. Try again in a minute.",
  unreachable: "DAEX Cloud couldn't reach the Mac service. Try again in a minute.",
  /** The delete's stop failed: the Mac may still run, so it stays, shown as it is. */
  notStopped: "DAEX Cloud couldn't stop the Mac, so it wasn't deleted. Try again in a minute.",
} as const;

/**
 * Whether a Mac whose delete NoMac made wait is stopped for sure: its meter
 * is closed and no session of it still runs (one `stopMac` stopped is
 * `stopping` or gone). A stop that failed leaves the session running, and
 * such a Mac is never hidden as deleted.
 */
export async function macStoppedForDelete(env: CloudEnv, instanceId: string): Promise<boolean> {
  const row = await env.DB.prepare("select status, mac_session_id, mac_state from cloud_computers where instance_id = ?")
    .bind(instanceId).first<{ status: string; mac_session_id: string | null; mac_state: string | null }>();
  if (!row || isMeteredStatus(row.status)) return false;
  return row.mac_session_id == null || row.mac_state === "stopping" || row.mac_state === "stopped";
}
/** NoMac refused a Mac's delete for a reason that is no wait: reported, never retried as one. */
export const MAC_DELETE_FAILED_SENTENCE = "DAEX Cloud couldn't delete the Mac. DAEX has been told. Try again later.";
export const MAC_DELETE_FAILED_CODE = "mac_delete_failed";

/**
 * NoMac's answer to a label's delete, as an error, or null when the label is
 * gone (deleted now, or already: 404). A wait is `try_again`: a Mac of the
 * label still runs or shuts down (`label_in_use`), its drive still saves
 * (`label_busy`, `drive_saving`), or NoMac didn't answer or asks to slow down
 * (5xx, a timeout, 429). Anything else is a real refusal, with
 * `MAC_DELETE_FAILED_SENTENCE`.
 */
export function macLabelDeleteError(answer: NomacAnswer, instanceId: string): CloudProviderError | null {
  if (answer.status < 400 || answer.status === 404) return null;
  const { code } = errorOf(answer);
  const wait = code === "label_in_use" ? MAC_DELETE_WAIT_SENTENCES.shutting_down
    : code === "label_busy" || code === "drive_saving" ? MAC_DELETE_WAIT_SENTENCES.saving
    : answer.status === 429 || answer.status >= 500 ? MAC_DELETE_WAIT_SENTENCES.unreachable
    : null;
  if (wait) {
    logCloud("cloud.mac_delete_waits", { instanceId, status: answer.status, code });
    return new CloudProviderError(wait, TRY_AGAIN_CODE, 503);
  }
  // Reported by the caller, once: a person's delete answers it (502), the sweep once per Mac (`deleteOwedComputers`).
  logCloud("cloud.mac_delete_refused", { instanceId, status: answer.status, code });
  return new CloudProviderError(MAC_DELETE_FAILED_SENTENCE, MAC_DELETE_FAILED_CODE, 502);
}

/**
 * Deletes the Mac and its drive. NoMac refuses while a Mac of the label runs
 * or its last save still uploads: the delete stops it and answers
 * `try_again` (`macLabelDeleteError`). A launch's delete and a person's
 * delete then mark it (`markMacDeleteAfterSave`) and the sweep finishes it;
 * a free's job and an account's deletion try again themselves.
 */
export async function deleteMac(env: CloudEnv, row: ComputerRow, now: number): Promise<void> {
  if (row.mac_session_id || row.mac_state === "queued") await stopMac(env, row, now, "delete");
  const label = row.mac_label ?? macLabelOf(env, row.instance_id);
  const refused = macLabelDeleteError(await macCall(env, "DELETE", `/labels/${encodeURIComponent(label)}`), row.instance_id);
  if (refused) throw refused;
}

/**
 * Why a Mac's delete waits for NoMac (`mac_delete_after_save_json`): who
 * asked and why, and for a delete that keeps no lane, what runs once the Mac
 * is gone (`after`: `afterComputerDeleted`; a launch's delete runs none).
 */
export type MacDeleteAfterSave = {
  who: string | null;
  reason: string;
  /** Reporting only. Deleting the lane can clear its keep mark before the computer closes. */
  wasFree?: true;
  /** `laneId`, `machineKey`: the row's, as at the delete (its close clears the lane). */
  after?: { personDeletedLane: boolean; laneId: string | null; machineKey: string | null; laneName?: string | null; laneOrigin?: string | null; laneBranch?: string | null } & AfterDeleteOptions;
};

/**
 * A Mac whose delete NoMac refused for now (`try_again`): stopped already, it
 * is gone for the person from this write (no place on the account, not in
 * the lists, can't start), and the launch sweep deletes it and its drive once
 * NoMac lets it go (`deleteOwedComputers`).
 */
export async function markMacDeleteAfterSave(env: CloudEnv, pass: DeletePass, why: MacDeleteAfterSave, now: number): Promise<void> {
  const row = pass.computer;
  // A second mark (a launch's delete and a person's, both waiting at once) keeps the first's time, its who and
  // reason, and the sweep's retry facts, and adds what runs after the delete (`after`) when the first had none:
  // `json_patch(new, first)` lets the first win every key it has.
  await env.DB.batch([env.DB.prepare(`
    update cloud_computers set mac_delete_after_save_at = coalesce(mac_delete_after_save_at, ?1),
      mac_delete_after_save_json = case when json_valid(mac_delete_after_save_json) then json_patch(?2, mac_delete_after_save_json) else ?2 end
    where instance_id = ?3 and user_id = ?4 and deleted_at is null
  `).bind(now, JSON.stringify(why), row.instance_id, row.user_id), forgetAskStatement(env, row.instance_id)]);
}

/* ---- The boot job ---- */

/** What the boot job runs: the drive's own boot script (the template puts it there; `infra/ade-cloud-mac/`). */
const MAC_BOOT_COMMAND = '"$HOME/drive/.daex/boot.sh"';
/** What an exec runs first, so `ade` and its home are the brain's. */
const MAC_EXEC_PRELUDE = '[ -f "$HOME/drive/.daex/env.sh" ] && . "$HOME/drive/.daex/env.sh"; ';

function bootEnvOf(row: Pick<ComputerRow, "mac_boot_env_json">): Record<string, string> {
  try {
    const parsed = row.mac_boot_env_json ? JSON.parse(row.mac_boot_env_json) as unknown : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

/**
 * Starts DAEX on a ready Mac: once per session (the row's
 * `mac_booted_session` is the claim). A first boot gets its launch's join
 * code, worked out again from the launch (`macBootJoinCode`); later boots
 * need none, the brain on the drive is signed in. `ADE_MIN_VERSION` brings
 * the drive's brain up to the channel's release. A failed job gives the
 * claim back, so the tick tries again.
 */
/**
 * Unset `MAC_DIRECTORY_URL` (production): nothing, so the brain uses its built-in production account server and
 * Clerk. A test Worker names itself and its own Clerk, with the override a release build needs to trust either
 * (`shouldIgnoreDevelopmentAccountDirectoryUrl`); its sign-in links are on that Clerk (`trustedSignInLink`).
 */
function testWorkerAccountEnv(env: CloudEnv): Record<string, string> {
  const directory = env.MAC_DIRECTORY_URL?.trim();
  if (!directory) return {};
  const clerk: Record<string, string> = {};
  for (const key of ["CLERK_ISSUER", "CLERK_JWKS_URL", "CLERK_OAUTH_CLIENT_ID"] as const) {
    const value = env[key]?.trim();
    if (value) clerk[key] = value;
  }
  return { ADE_ACCOUNT_DIRECTORY_URL: directory, ADE_ALLOW_DEVELOPMENT_CLERK: "1", ...clerk };
}

/** How long a webhook's one provider read may take (`drive.deleted`'s label): NoMac waits 5 s for the answer. */
const MAC_WEBHOOK_READ_MS = 3_000;
/** How long a boot started from a client's read waits on its job: inside `waitUntil`'s time; the tick finishes a longer one. */
const MAC_BOOT_READ_WAIT_S = 20;
/**
 * A boot's claim carries this mark (`pending:<ms>`) in `mac_boot_job_id` until NoMac's answer is saved, in the
 * claim's own write: a worker cut between the claim and the answer leaves the mark, never a claim that looks done.
 */
const MAC_BOOT_PENDING = "pending:";
/** A mark older than any boot's answer (the tick's 50 s wait and its margin): its worker was cut, and the tick boots again. */
const MAC_BOOT_PENDING_MS = 2 * 60_000;
const bootPendingSince = (jobId: string): number | null => (jobId.startsWith(MAC_BOOT_PENDING) ? Number(jobId.slice(MAC_BOOT_PENDING.length)) || 0 : null);
/**
 * How long a client's read waits on NoMac's session read. It answers in under
 * 0.1 s, except at the moment a Mac turns ready (6.5 s measured on dev): a read
 * past this answers with the row, and the tick or the next read catches up.
 */
const MAC_SESSION_READ_CLIENT_MS = 1_500;
/** At most one client read of a Mac reaches NoMac in this time, whoever polls. */
const MAC_CLIENT_READ_HOLD_MS = 10_000;

export async function bootMac(env: CloudEnv, row: ComputerRow, sessionId: string, now: number, waitSeconds = 50): Promise<"booted" | "taken" | "failed"> {
  const claimed = await env.DB.prepare("update cloud_computers set mac_booted_session = ?, mac_boot_job_id = ? where instance_id = ? and mac_session_id = ? and coalesce(mac_booted_session, '') <> ? and mac_delete_after_save_at is null and (mac_stopped_session_id is not mac_session_id or status = 'running')")
    .bind(sessionId, `${MAC_BOOT_PENDING}${now}`, row.instance_id, sessionId, sessionId).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return "taken";
  await followAccountTrack(env, row, now);
  const channel = channelOfComputer(row);
  const bootEnv: Record<string, string> = {
    ...bootEnvOf(row),
    ADE_HOST_INSTANCE_ID: `cloud:${row.instance_id}`,
    ADE_CLOUD_INSTANCE_ID: row.instance_id,
    ADE_CLOUD_CHANNEL: channel,
    // The run the brain reports from (its drive's use is kept only for this session: `recordMacLiveDrive`).
    ADE_CLOUD_MAC_SESSION: sessionId,
    ...testWorkerAccountEnv(env),
  };
  const launchId = bootEnv.ADE_LAUNCH_ID;
  const [rawMinVersion, code] = await Promise.all([
    readSetting(env, `mac_min_version_${channel}`),
    launchId ? macBootJoinCode(env, launchId, row.instance_id, now) : Promise.resolve(null),
  ]);
  const minVersion = rawMinVersion?.trim();
  if (minVersion && MAC_VERSION_SHAPE.test(minVersion)) bootEnv.ADE_MIN_VERSION = minVersion;
  if (launchId) {
    if (code) bootEnv.ADE_LAUNCH_JOIN = code;
    else delete bootEnv.ADE_LAUNCH_ID;
  }
  const answer = await macCall(env, "POST", `/mac/sessions/${encodeURIComponent(sessionId)}/jobs?wait=${waitSeconds}`, {
    argv: ["/bin/bash", "-lc", MAC_BOOT_COMMAND],
    env: bootEnv,
    timeout_seconds: MAC_BOOT_TIMEOUT_S,
  }, `ade-mac-boot-${sessionId}-${row.mac_boot_failures ?? 0}`, waitTimeoutMs(waitSeconds));
  const job = (answer.body?.job ?? answer.body) as BootJob | null;
  if (answer.status >= 400 || (typeof job?.exit_code === "number" && job.exit_code !== 0)) {
    await bootFailed(env, row, sessionId, now, { status: answer.status, exitCode: typeof job?.exit_code === "number" ? job.exit_code : null });
    return "failed";
  }
  // Still running after the wait (a brain update on a slow link): its job is read on the next tick (`checkBootJob`).
  const running = typeof job?.exit_code !== "number" && typeof job?.id === "string" ? job.id : null;
  await env.DB.prepare("update cloud_computers set mac_boot_job_id = ? where instance_id = ? and mac_booted_session = ?").bind(running, row.instance_id, sessionId).run();
  logCloud("cloud.mac_booted", { instanceId: row.instance_id, state: typeof job?.state === "string" ? job.state : null });
  return "booted";
}

type BootJob = { id?: unknown; state?: unknown; exit_code?: unknown };

/** The most boots one session gets: at the next failure the Mac is stopped and its start reads as failed. */
const MAC_BOOT_ATTEMPTS = 3;

/**
 * A boot that failed: the claim goes back, so the tick boots again, until
 * `MAC_BOOT_ATTEMPTS` failures of the session. Then the Mac is stopped (it
 * would bill with no DAEX on it) and the start reads `unavailable`.
 */
async function bootFailed(env: CloudEnv, row: ComputerRow, sessionId: string, now: number, details: { status: number; exitCode: number | null }): Promise<void> {
  const counted = await env.DB.prepare(`update cloud_computers set mac_booted_session = null, mac_boot_job_id = null, mac_boot_failures = coalesce(mac_boot_failures, 0) + 1
    where instance_id = ? and mac_booted_session = ? returning mac_boot_failures`).bind(row.instance_id, sessionId).first<{ mac_boot_failures: number }>();
  reportCloudFailure("cloud.mac_boot_failed", { instanceId: row.instance_id, ...details, failures: counted?.mac_boot_failures ?? null }, "cloud-mac");
  if (!counted || counted.mac_boot_failures < MAC_BOOT_ATTEMPTS) return;
  await stopMac(env, { ...row, mac_session_id: sessionId }, now, "boot_failed");
  await env.DB.prepare("update cloud_computers set mac_start_failed = 'unavailable' where instance_id = ?").bind(row.instance_id).run();
  await failMacLaunchAtBootCap(env, row.instance_id, now);
  await sendOwnerAlert(env, {
    key: `nomac_mac_boot:${new Date(now).toISOString().slice(0, 10)}`,
    kind: "nomac_mac_boot_failed",
    userId: null,
    subject: "DAEX Cloud: a Mac failed to start DAEX",
    reason: `A DAEX Cloud Mac failed its boot job ${MAC_BOOT_ATTEMPTS} times and was stopped. Read the cloud-mac failures for the exit codes.`,
  }, now);
}

/**
 * A claim whose worker was cut before NoMac's answer was saved (its mark is old): the claim goes back with no
 * failure counted, and the boot runs again with the same key (`mac_boot_failures` unchanged), so NoMac answers
 * the job it already made, or makes it once.
 */
async function resumeBoot(env: CloudEnv, row: ComputerRow, sessionId: string, now: number, waitSeconds?: number): Promise<void> {
  const freed = await env.DB.prepare("update cloud_computers set mac_booted_session = null, mac_boot_job_id = null where instance_id = ? and mac_booted_session = ? and mac_boot_job_id = ?")
    .bind(row.instance_id, sessionId, row.mac_boot_job_id ?? "").run();
  if ((freed.meta?.changes ?? 0) !== 1) return;
  logCloud("cloud.mac_boot_resumed", { instanceId: row.instance_id });
  await bootMac(env, { ...row, mac_session_id: sessionId, mac_booted_session: null, mac_boot_job_id: null }, sessionId, now, waitSeconds);
}

/** A boot job that was still running at its first answer, read again: ended well, the mark goes; failed, it counts as a failed boot. */
async function checkBootJob(env: CloudEnv, row: ComputerRow, sessionId: string, now: number): Promise<void> {
  const jobId = row.mac_boot_job_id;
  if (!jobId) return;
  const answer = await macCall(env, "GET", `/mac/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(jobId)}`);
  const job = (answer.body?.job ?? answer.body) as BootJob | null;
  if (answer.status === 404 || (answer.status < 300 && job?.exit_code === 0)) {
    await env.DB.prepare("update cloud_computers set mac_boot_job_id = null where instance_id = ? and mac_boot_job_id = ?").bind(row.instance_id, jobId).run();
  } else if (answer.status < 300 && typeof job?.exit_code === "number") {
    await bootFailed(env, row, sessionId, now, { status: answer.status, exitCode: job.exit_code });
  }
}

/**
 * The Mac's brain is busy (`POST /cloud/instances/:id/use`): one empty command
 * at most every `MAC_TOUCH_EVERY_MS`, so NoMac's idle clock (commands, SSH,
 * the desktop; never a background service) doesn't stop it under a long build.
 * The claim is one conditional update, so two reports at once run one command.
 */
export async function touchMac(env: CloudEnv, row: ComputerRow, now: number): Promise<void> {
  if (!row.mac_session_id || row.mac_state !== "running") return;
  const claimed = await env.DB.prepare("update cloud_computers set mac_touched_at = ? where instance_id = ? and mac_session_id = ? and coalesce(mac_touched_at, 0) <= ?")
    .bind(now, row.instance_id, row.mac_session_id, now - MAC_TOUCH_EVERY_MS).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return;
  const answer = await macCall(env, "POST", `/mac/sessions/${encodeURIComponent(row.mac_session_id)}/jobs`, { argv: ["/usr/bin/true"], timeout_seconds: 10 },
    `ade-mac-touch-${row.mac_session_id}-${now}`);
  if (answer.status >= 300) {
    // Given back, so the next report tries again.
    await env.DB.prepare("update cloud_computers set mac_touched_at = null where instance_id = ? and mac_touched_at = ?").bind(row.instance_id, now).run();
    reportCloudFailure("cloud.mac_touch_failed", { instanceId: row.instance_id, status: answer.status, code: errorOf(answer).code }, "cloud-mac");
  }
}

/**
 * Why a command can't run on this Mac now, or null when its session runs. An
 * exec never starts a Mac: one takes minutes to start, longer than a command
 * waits, so a start for it would only bill a computer that runs nothing. A
 * caller that needs it starts it and waits for `running` first.
 */
export function macExecRefusal(row: Pick<ComputerRow, "mac_session_id" | "mac_state">): string | null {
  if (row.mac_session_id && row.mac_state === "running") return null;
  return row.mac_state === "queued" || row.mac_state === "starting"
    ? "The Mac is still starting, so nothing was run. Try again in a minute."
    : "The Mac is stopped, so nothing was run. Start it (a Mac takes a few minutes), then try again.";
}

/** Runs a command on the running Mac as a NoMac job; `try_again` with `macExecRefusal`'s sentence while it isn't running. */
export async function execMac(env: CloudEnv, row: ComputerRow, command: string, timeoutMs = 60_000): Promise<CloudExecResult> {
  const refusal = macExecRefusal(row);
  const sessionId = row.mac_session_id;
  if (refusal || !sessionId) throw new CloudProviderError(refusal ?? "The Mac isn't running.", TRY_AGAIN_CODE, 409);
  const timeoutSeconds = Math.max(5, Math.min(3_600, Math.ceil(timeoutMs / 1000)));
  let answer = await macCall(env, "POST", `/mac/sessions/${encodeURIComponent(sessionId)}/jobs?wait=${Math.min(50, timeoutSeconds)}`, {
    argv: ["/bin/bash", "-lc", `${MAC_EXEC_PRELUDE}${command}`],
    timeout_seconds: timeoutSeconds,
  }, `ade-mac-exec-${crypto.randomUUID()}`, waitTimeoutMs(50));
  const deadline = Date.now() + timeoutMs;
  const jobOf = (value: NomacAnswer) => (value.body?.job ?? value.body) as { id?: unknown; state?: unknown; exit_code?: unknown; stdout?: unknown; stderr?: unknown } | null;
  let job = jobOf(answer);
  while (answer.status < 400 && (job?.state === "running" || job?.state === "queued") && typeof job.id === "string" && Date.now() < deadline) {
    answer = await macCall(env, "GET", `/mac/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.id)}?wait=${Math.max(1, Math.min(40, Math.ceil((deadline - Date.now()) / 1000)))}`, undefined, undefined, waitTimeoutMs(50));
    job = jobOf(answer);
  }
  if (answer.status >= 400 || typeof job?.exit_code !== "number") {
    throw new CloudProviderError("DAEX Cloud did not answer in time. Try again.", answer.status >= 400 ? errorOf(answer).code : "timeout", answer.status >= 400 ? 502 : 0);
  }
  return { exitCode: job.exit_code, stdout: typeof job.stdout === "string" ? job.stdout : "", stderr: typeof job.stderr === "string" ? job.stderr : "" };
}

/* ---- The screen ---- */

/**
 * `POST /cloud/instances/:id/mac-view`: a link to the running Mac's screen,
 * as the phone's view link is made (`NOMAC_PHONE.view`): NoMac's page for
 * this session, ready to embed, signed for this account alone when the embed
 * secret is set (a copied link opens nothing), and no origin pinned, so the
 * desktop, the web client and the phone's web view open it alike. `control`
 * false: watch only. A Mac that isn't on is refused (409), never started.
 */
export async function viewMac(env: CloudEnv, row: ComputerRow, control: boolean, now: number): Promise<CloudMacViewLink> {
  if (!isMacRow(row)) throw new CloudProviderError(CLOUD_MAC_VIEW_NOT_A_MAC_SENTENCE, "not_a_mac", 409);
  const sessionId = row.mac_session_id;
  if (!sessionId || row.mac_state !== "running") {
    const starting = row.mac_state === "queued" || row.mac_state === "starting";
    throw new CloudProviderError(starting ? CLOUD_MAC_VIEW_STARTING_SENTENCE : CLOUD_MAC_VIEW_STOPPED_SENTENCE, "mac_not_running", 409);
  }
  const link = await nomacViewLink(env, `/api/v1/mac/sessions/${encodeURIComponent(sessionId)}/view`, sessionId, phoneLabelFor(row.user_id), control, now);
  if (!link.ok) {
    const { answer } = link;
    // The session ended between the row's read and NoMac's: it is stopped now (the tick settles the row).
    if (answer.status === 404 || answer.status === 410) throw new CloudProviderError(CLOUD_MAC_VIEW_STOPPED_SENTENCE, "mac_not_running", 409);
    reportCloudFailure("cloud.mac_view_failed", { instanceId: row.instance_id, status: answer.status, code: errorOf(answer).code }, "cloud-mac");
    throw new CloudProviderError("DAEX Cloud couldn't show the Mac's screen right now. Try again in a moment.", "mac_view_failed", 502);
  }
  // Ready to embed; the URL keeps the `#visitor=` signature.
  const url = new URL(link.url);
  url.searchParams.set("embed", "1");
  return { url: url.toString(), expiresAt: link.expiresAt, control, provider: "nomac" };
}

/* ---- Create ---- */

/**
 * Makes a Mac for a reservation (`createComputer`). The pending row learns it
 * is a Mac first, so a create that dies after NoMac's answer is adopted by
 * the tick (`listMacInstances` lists a pending Mac with its request id). The
 * env the boot job will pass is kept without the join code.
 */
export async function createMac(env: CloudEnv, input: CloudCreateInput): Promise<CloudInstance> {
  const requestId = input.metadata?.ade_request_id;
  if (!requestId) throw new CloudProviderError("DAEX Cloud couldn't make that Mac.", "bad_request", 400);
  // The reservation this create is for: a request id is only ever one account's, and one live row of it
  // (`reserveComputer` refuses both), so it names this account's own row.
  const pending = await env.DB.prepare("select * from cloud_computers where request_id = ? and deleted_at is null and instance_id like 'pending:%' limit 1")
    .bind(requestId).first<ComputerRow>();
  if (!pending) throw new CloudProviderError("DAEX Cloud couldn't make that Mac.", "bad_request", 409);
  // A retry of this create keeps the id it was given; a new reservation gets its own.
  const instanceId = macMetadataOf(pending).ade_mac_instance_id ?? await macInstanceIdFor(pending.instance_id);
  if (!looksLikeMacId(instanceId)) throw new CloudProviderError("DAEX Cloud couldn't make that Mac.", "bad_request", 409);
  const { ADE_LAUNCH_JOIN: _join, ...keptEnv } = input.env ?? {};
  const metadata = { ...(input.metadata ?? {}), ade_mac_instance_id: instanceId };
  const row = await env.DB.prepare(`
    update cloud_computers set provider = 'nomac', os = 'mac', mac_label = ?, mac_state = 'queued', mac_state_at = ?,
      mac_metadata_json = ?, mac_boot_env_json = ?
    where instance_id = ? and deleted_at is null
    returning *
  `).bind(macLabelOf(env, instanceId), Date.now(), JSON.stringify(metadata), JSON.stringify(keptEnv), pending.instance_id).first<ComputerRow>();
  if (!row) throw new CloudProviderError("DAEX Cloud couldn't make that Mac.", "bad_request", 409);
  await withBotLink(env, row);
  // The start writes on the pending row, keyed at NoMac by the Mac's own id: a retry reaches the same session.
  const status = await startMac(env, row, Date.now(), instanceId);
  return { ...macInstanceOf({ ...row, instance_id: instanceId, status }), status, metadata };
}

/* ---- Listing and the tick ---- */

/**
 * Every Mac as an instance, from the rows (no call to NoMac): the tick and
 * the lists read them like Agent 37's. A pending Mac whose create got a
 * session is listed by its own id and request tag, so the tick adopts it.
 */
export async function listMacInstances(env: CloudEnv): Promise<CloudInstance[]> {
  const rows = await env.DB.prepare(`
    select instance_id, name, status, created_at, deleted_at, provider, mac_state, mac_session_id, mac_metadata_json
    from cloud_computers where provider = 'nomac' and deleted_at is null
  `).all<MacListRow>();
  return macInstancesOf(rows.results ?? []);
}

/** What `macInstancesOf` reads of a row. */
type MacListRow = Pick<ComputerRow, "instance_id" | "name" | "status" | "created_at" | "deleted_at" | "provider" | "mac_state" | "mac_session_id" | "mac_metadata_json">;

/** The Macs among rows the caller read already (one account's, for its list), as `listMacInstances` lists them. */
export function macInstancesOf(rows: readonly MacListRow[]): CloudInstance[] {
  const out: CloudInstance[] = [];
  for (const row of rows) {
    if (!isMacRow(row) || row.deleted_at != null) continue;
    if (row.instance_id.startsWith("pending:")) {
      const id = macMetadataOf(row).ade_mac_instance_id;
      if (id && looksLikeMacId(id) && row.mac_session_id) out.push({ ...macInstanceOf({ ...row, instance_id: id }), status: macStatusOf((row.mac_state as CloudMacStateName | null) ?? "starting") });
      continue;
    }
    out.push(macInstanceOf(row));
  }
  return out;
}

/** The Mac row for an id, or null for any other computer. */
export async function macRowOf(env: CloudEnv, id: string): Promise<ComputerRow | null> {
  if (!looksLikeMacId(id)) return null;
  const row = await env.DB.prepare("select * from cloud_computers where instance_id = ? and deleted_at is null").bind(id).first<ComputerRow>();
  return isMacRow(row) ? await withBotLink(env, row) : null;
}

/**
 * Reads the Mac a row has now and writes what changed, then boots it when it
 * just became ready. The webhook and the tick both run it; it is safe twice.
 *
 * `background` marks a client's read, which writes one thing only: a Mac NoMac
 * says is ready moves to running (`moveMacToReady`, the webhook's own guarded
 * move, so a late `mac.ready` leaves nobody on "Starting"). Every other change
 * is the tick's and the webhook's. It also starts a boot that is due, and
 * reaches NoMac at most once per Mac in `MAC_CLIENT_READ_HOLD_MS` (every app on
 * every device polls the same Mac), for at most `MAC_SESSION_READ_CLIENT_MS`.
 * With a `waitUntil` the boot runs after
 * the answer, with a short wait (a job still running then is finished by the
 * tick, `checkBootJob`); null leaves the boot to the tick. Undefined (the tick,
 * the webhook) writes what changed and boots inline.
 */
export async function syncMac(env: CloudEnv, row: ComputerRow, now: number, reason: string, background?: CloudWaitUntil | null): Promise<MacSession | null> {
  if (!row.mac_session_id) return null;
  const client = background !== undefined;
  if (client) {
    if (!background) return null;
    const held = await env.DB.prepare("update cloud_computers set mac_read_at = ? where instance_id = ? and coalesce(mac_read_at, 0) <= ?")
      .bind(now, row.instance_id, now - MAC_CLIENT_READ_HOLD_MS).run();
    if ((held.meta?.changes ?? 0) !== 1) return null;
  }
  const session = await readSession(env, row.mac_session_id, client ? { timeoutMs: MAC_SESSION_READ_CLIENT_MS } : {});
  if (session === "unreadable" || (session && session.id !== row.mac_session_id)) return null;
  if (session && isLiveSession(session) && session.state !== "stopping" && row.mac_stopped_session_id === session.id && row.status !== "running") {
    // DAEX asked to stop it. Still starting on the row, the stop never got NoMac's answer: the tick asks it again.
    if (!client && row.status === "starting") await stopMac(env, row, now, "stop_retried");
    return null;
  }
  if (!client) {
    const statements = macObservedStatements(env, row, session, now, reason);
    if (statements.length) await env.DB.batch(statements);
  } else if (session?.state === "ready") {
    await moveMacToReady(env, row, session, now, reason);
  }
  let work: (() => Promise<unknown>) | null = null;
  if (session && session.state === "ready" && row.mac_booted_session !== session.id) {
    work = () => bootMac(env, { ...row, mac_session_id: session.id }, session.id, now, background ? MAC_BOOT_READ_WAIT_S : undefined);
  } else if (session && session.state === "ready" && row.mac_boot_job_id) {
    const pendingSince = bootPendingSince(row.mac_boot_job_id);
    if (pendingSince == null) work = () => checkBootJob(env, row, session.id, now);
    else if (now - pendingSince > MAC_BOOT_PENDING_MS) work = () => resumeBoot(env, row, session.id, now, background ? MAC_BOOT_READ_WAIT_S : undefined);
  }
  if (!work) return session;
  if (background === undefined) {
    await work();
  } else if (background) {
    background(work().catch((error: unknown) => {
      reportCloudFailure("cloud.mac_boot_from_read_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
    }));
  }
  return session;
}

/**
 * The tick's Mac part, before the computers are read (`cron.ts`): every live
 * Mac read once from NoMac (a missed webhook can't leave one running or
 * billed); a ready Mac with no boot booted; a session near its time limit
 * extended while the account has credits; a start ADE held tried again (an
 * hour at most); a Mac whose account the switch no longer reaches stopped;
 * and NoMac sessions of labels with no live Mac stopped.
 */
export async function runMacTick(env: CloudEnv, now: number): Promise<void> {
  if (!env.NOMAC_API_KEY?.trim()) return;
  const rows = await withBotLinks(
    env,
    (await env.DB.prepare("select * from cloud_computers where provider = 'nomac' and deleted_at is null and instance_id not like 'pending:%' and (mac_session_id is not null or mac_state = 'queued')").all<ComputerRow>()).results ?? [],
  );
  const settings = await readCloudSettings(env);
  const mode = await macMode(env, settings);
  // Off with nothing live: no NoMac call at all.
  if (mode === "off" && rows.length === 0) return;
  let retries = 0;
  const reached = new Map<string, Promise<boolean>>();
  const reaches = (userId: string): Promise<boolean> => {
    let answer = reached.get(userId);
    if (!answer) {
      answer = macReaches(env, userId, settings);
      reached.set(userId, answer);
    }
    return answer;
  };
  const blockedCache = new Map<string, Promise<boolean>>();
  const isBlocked = (userId: string): Promise<boolean> => {
    let answer = blockedCache.get(userId);
    if (!answer) {
      answer = isCloudBlocked(env, userId);
      blockedCache.set(userId, answer);
    }
    return answer;
  };
  const processRow = async (row: ComputerRow): Promise<void> => {
    try {
      if (!await reaches(row.user_id)) {
        // The switch went back: the Mac stops, its drive stays under the normal cleanup clock, nothing bills after.
        await stopMac(env, row, now, "mac_switch_off");
        return;
      }
      if (await isBlocked(row.user_id)) {
        await stopMac(env, row, now, "account_blocked");
        return;
      }
      if (!row.mac_session_id) {
        if (now > macHoldEndsAt(row, now)) {
          await env.DB.batch([
            // With its token: a retry under way (`drive.saved`) loses its claim, and stops the session it gets.
            env.DB.prepare("update cloud_computers set mac_state = 'stopped', mac_state_at = ?, mac_start_failed = 'queue_expired', mac_start_token = null where instance_id = ? and mac_session_id is null and mac_state = 'queued'").bind(now, row.instance_id),
            ...statusChangeStatements(env, row, "stopped", now, "mac_queue_expired",
              { sql: "exists (select 1 from cloud_computers where instance_id = ? and mac_session_id is null and mac_state = 'stopped')", binds: [row.instance_id] }),
          ]);
        } else if (retries++ < MAC_RETRY_PER_TICK) {
          // Observed, not asked: a person's own start already counted as use, and a timer's never does (`timerIdle.ts`).
          await startMac(env, row, now, row.instance_id, { retry: true, reason: "start_watch_retry" });
        }
        return;
      }
      await syncAndExtendMac(env, row, now, "seen_by_tick");
    } catch (error) {
      reportCloudFailure("cloud.mac_tick_failed", { code: error instanceof CloudProviderError ? error.code : "unknown" }, "cloud-mac");
    }
  };
  // Group by account so distinct accounts tick 4-way concurrently while Macs
  // sharing one account run serially and never race on the same credit balance.
  const rowsByUser = new Map<string, ComputerRow[]>();
  for (const row of rows) {
    const group = rowsByUser.get(row.user_id);
    if (group) group.push(row);
    else rowsByUser.set(row.user_id, [row]);
  }
  await runWithConcurrency([...rowsByUser.values()], 4, async (accountRows) => {
    for (const row of accountRows) await processRow(row);
  });
  if (mode === "off") return;
  await stopOrphanSessions(env, now).catch((error: unknown) => {
    reportCloudFailure("cloud.mac_orphans_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
  });
}

/** Reads the Mac (`syncMac`), then extends it when its time limit is near: the tick's part, and `mac.ending_soon`'s. */
async function syncAndExtendMac(env: CloudEnv, row: ComputerRow, now: number, reason: string): Promise<void> {
  const session = await syncMac(env, row, now, reason);
  const deadline = macDeadlineOf(session);
  if (session?.state === "ready" && deadline != null && deadline > now && deadline - now < MAC_EXTEND_WITHIN_MS) {
    await extendMac(env, row, session.id, deadline, now);
  }
}

/**
 * NoMac adds minutes to the existing deadline and raises the spend cap by
 * their cost. A repeat can buy more time even after a lost response, so
 * claim this deadline before dispatch and reconcile on the next session GET.
 */
async function extendMac(env: CloudEnv, row: ComputerRow, sessionId: string, deadline: number, now: number): Promise<void> {
  if (await isCloudBlocked(env, row.user_id)) return;
  // Check whether any extension minutes can be purchased BEFORE running hung-Mac checks so a short
  // low-credit session finishes its already-purchased time cleanly.
  const remaining = Math.ceil((deadline - now) / 60_000);
  const minutes = Math.min(MAC_RUN_MINUTES, await macCreditMinutesLeft(env, row.user_id, now, Boolean(row.upstream)) - remaining);
  if (!Number.isSafeInteger(minutes) || minutes < 1) return;
  // Preserve the 30-minute post-wake launch grace (matching `sleepHungComputers`) so a newly started
  // Mac with a short initial deadline is never stopped before its brain checks in.
  const awakeMs = Math.min(
    now - Math.max(row.status_changed_at ?? row.awake_since ?? row.created_at, row.update_started_at ?? 0),
    now - (row.last_awake_at ?? row.awake_since ?? row.created_at),
  );
  if (awakeMs >= 30 * 60_000) {
    // Verify the Mac brain is alive and actively working before extending its 4-hour hard deadline.
    // Do NOT swallow D1 read errors into `null` — let transient read failures propagate to the tick
    // error handler and retry next tick rather than stopping an active Mac.
    const [activity, guard, machine, paidRow] = await Promise.all([
      env.DB.prepare("select running_agents, reported_at from cloud_computer_activity where instance_id = ?")
        .bind(row.instance_id).first<{ running_agents: number; reported_at: number }>(),
      env.DB.prepare("select guard_active_at, active_work_at, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start from cloud_wake_guards where instance_id = ?")
        .bind(row.instance_id).first<{
          guard_active_at: number | null;
          active_work_at: number | null;
          timed_wake_streak: number | null;
          timed_wake_streak_active_at: number | null;
          timed_wake_window_start: number | null;
        }>(),
      row.machine_key
        ? env.DB.prepare("select last_seen_at from machines where user_id = ? and machine_key = ?")
          .bind(row.user_id, row.machine_key).first<{ last_seen_at: number | null }>()
        : Promise.resolve(null),
      env.DB.prepare(`select 1 as paid from cloud_accounts where user_id = ? and (${PAID_RULES_SQL})`)
        .bind(row.user_id).first<{ paid: number }>(),
    ]);
    const effectiveLastActiveAt = Math.max(row.last_active_at ?? 0, guard?.guard_active_at ?? 0) || null;
    const staleHumanWork = effectiveLastActiveAt == null || now - effectiveLastActiveAt >= 90 * 60_000;
    const cappedFreeCron = paidRow == null && staleHumanWork && effectiveTimedWakeStreak(guard, now) >= TIMED_WAKE_CAP_FREE;
    const brainAlive = (activity?.reported_at != null && now - activity.reported_at < 15 * 60_000)
      || (machine?.last_seen_at != null && now - machine.last_seen_at < 15 * 60_000);
    const activeWork = !cappedFreeCron && (
      (activity?.running_agents ?? 0) > 0
      || (guard?.active_work_at != null && now - guard.active_work_at < 30 * 60_000)
      || !staleHumanWork
    );
    if (!brainAlive || !activeWork) {
      // Apply the same joining-launch, server-job, and sign-in exclusions as `sleepHungComputers`.
      const [joining, inJobs, signingIn] = await Promise.all([
        computersJoiningLaunches(env, now),
        computersInJobs(env),
        computersSigningIn(env, now),
      ]);
      if (!joining.has(row.instance_id) && !inJobs.has(row.instance_id) && !signingIn.includes(row.instance_id)) {
        logCloud("cloud.mac_hung_backstop_stopped", {
          instanceId: row.instance_id,
          brainAlive,
          runningAgents: activity?.running_agents ?? null,
          reportedAgeMs: activity?.reported_at != null ? now - activity.reported_at : null,
        });
        await stopMac(env, row, now, "hung_backstop");
        return;
      }
    }
  }
  const claimed = await env.DB.prepare(`update cloud_mac_sessions set extend_deadline_at = ?
    where session_id = ? and ended_at is null and upkeep = 0
      and (extend_deadline_at is null or extend_deadline_at < ?)
      and exists (select 1 from cloud_computers where instance_id = ? and mac_session_id = ?
        and mac_state = 'running' and mac_hard_deadline_at = ? and deleted_at is null
        and mac_delete_after_save_at is null and mac_stopped_session_id is not mac_session_id)`)
    .bind(deadline, sessionId, deadline, row.instance_id, sessionId, deadline).run();
  if (claimed.meta.changes !== 1) return;

  const answer = await macCall(env, "POST", `/mac/sessions/${encodeURIComponent(sessionId)}/extend`, { minutes },
    `ade-mac-extend-${sessionId}-${deadline}`);
  const session = macSessionOf(answer.body?.session);
  const next = macDeadlineOf(session);
  if (answer.status >= 300 || session?.id !== sessionId || next == null || next <= deadline) {
    // Never log the provider's free text (it can contain session details).
    const { code, message } = errorOf(answer);
    const reason = /spend.cap/i.test(message) ? "spend_cap"
      : /minutes|duration|time.limit/i.test(message) ? "duration"
      : /\b(?:ending|stopping|not running)\b/i.test(message) ? "ending"
      : "unknown";
    const failureCode = answer.status < 300 ? "invalid_response" : /^[a-z_]{1,48}$/.test(code) ? code : `http_${answer.status}`;
    const meta = { status: answer.status, code: failureCode, reason, minutes };
    if ((answer.status === 400 || answer.status === 409) && (code === "session_at_longest" || code === "session_not_running" || reason === "ending")) {
      logCloud("cloud.mac_extend_refused", meta);
    } else {
      reportCloudFailure("cloud.mac_extend_failed", meta, "cloud-mac", { reason, minutes });
    }
    return;
  }
  await env.DB.prepare(`update cloud_computers set mac_hard_deadline_at = ?
    where instance_id = ? and mac_session_id = ? and mac_hard_deadline_at = ?`)
    .bind(next, row.instance_id, sessionId, deadline).run();
}

/** A NoMac Mac with ADE's label and no Mac row that has it (a create lost before its row, a deleted computer): stopped. */
async function stopOrphanSessions(env: CloudEnv, now: number): Promise<void> {
  // NoMac lists a platform's labelled Macs only when asked for them (`labeled=true`); without it the list is refused.
  const answer = await macCall(env, "GET", "/mac/sessions?labeled=true&limit=100");
  if (answer.status !== 200) return;
  const sessions = (Array.isArray(answer.body?.sessions) ? answer.body.sessions as unknown[] : []).map(macSessionOf);
  const candidates: Array<{ session: MacSession; instanceId: string }> = [];
  for (const session of sessions) {
    if (!session || !isLiveSession(session) || session.state === "stopping") continue;
    const instanceId = instanceIdOfMacLabel(env, session.label);
    if (!instanceId) continue;
    const created = isoMs(session.created_at) ?? now;
    // A start in flight writes its session just after NoMac answers it: only older ones are orphans.
    if (now - created < 5 * 60_000) continue;
    candidates.push({ session, instanceId });
  }
  if (!candidates.length) return;
  const idsJson = JSON.stringify(candidates.map(({ session }) => session.id));
  const heldRows = (await env.DB.prepare(`
    select mac_session_id as id from cloud_computers
    where provider = 'nomac' and deleted_at is null and mac_session_id in (select value from json_each(?))
    union
    select session_id as id from cloud_mac_sessions
    where upkeep = 1 and session_id in (select value from json_each(?))
  `).bind(idsJson, idsJson).all<{ id: string }>()).results ?? [];
  const heldIds = new Set(heldRows.map((entry) => entry.id));
  for (const { session, instanceId } of candidates) {
    if (heldIds.has(session.id)) continue;
    // Re-check ownership right before DELETE so a concurrent startMac adoption while earlier
    // DELETEs were in flight can never tear down an adopted session.
    const adopted = await env.DB.prepare(`
      select 1 as held from cloud_computers
      where provider = 'nomac' and deleted_at is null and mac_session_id = ?
      union
      select 1 as held from cloud_mac_sessions
      where upkeep = 1 and session_id = ?
      limit 1
    `).bind(session.id, session.id).first<{ held: number }>();
    if (adopted) continue;
    await macCall(env, "DELETE", `/mac/sessions/${encodeURIComponent(session.id)}?confirm=true`);
    reportCloudFailure("cloud.mac_orphan_stopped", { instanceId }, "cloud-mac");
  }
}

/**
 * A NoMac webhook about a Mac (`mac.*`, `drive.*`), its signature already
 * checked: the label names the computer. Answered within NoMac's 5 s, so no
 * slow provider call runs before the answer:
 * - `mac.ready` and `mac.ended` apply the session they carry, for the row's
 *   current session only. A start moves only forward (`macReadyStatements`);
 *   an end is final. A repeat or an out-of-order one changes nothing.
 *   The boot after a start runs after the answer (`waitUntil`, short wait).
 * - `mac.ending_soon` (about 10 minutes before a stop) for the time limit
 *   reads and extends the Mac after the answer, as the tick does; for the spend
 *   cap or the credit it alerts the owner. `mac.queued` writes nothing: the
 *   tick reads every live Mac each minute.
 * - `drive.saved` starts a held Mac at once, after the answer: the save was
 *   what it waited for.
 * - An upkeep session's ready and end are settled first (`handleUpkeepWebhook`).
 * - `drive.deleted` is checked against NoMac's label (a short read) before
 *   the drive is called lost.
 * Throws when a write fails, so the delivery is not counted and NoMac sends it again.
 */
export async function handleMacWebhook(env: CloudEnv, type: string, data: Record<string, unknown> | null, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  const session = macSessionOf(data?.session);
  if (session && (type === "mac.ready" || type === "mac.ended") && await handleUpkeepWebhook(env, session, now, waitUntil)) return;
  // `mac.ending_soon` names its session by id and label alone, with no state.
  const named = data?.session && typeof data.session === "object" ? data.session as Record<string, unknown> : null;
  const drive = data?.drive && typeof data.drive === "object" ? data.drive as Record<string, unknown> : null;
  const label = (typeof named?.label === "string" ? named.label : null) ?? (typeof data?.label === "string" ? data.label : null) ?? (typeof drive?.label === "string" ? drive.label : null);
  const instanceId = instanceIdOfMacLabel(env, label);
  if (!instanceId) return;
  const row = await macRowOf(env, instanceId);
  if (!row) return;
  if (type === "drive.saved") {
    const used = typeof drive?.used_bytes === "number" ? drive.used_bytes : null;
    await env.DB.prepare("update cloud_computers set mac_drive_used_bytes = coalesce(?, mac_drive_used_bytes), mac_drive_saved_at = ? where instance_id = ?").bind(used, now, instanceId).run();
    const charged = typeof drive?.charge_microunits === "string" || typeof drive?.charge_microunits === "number" ? Math.max(0, Math.round(Number(drive.charge_microunits))) : 0;
    if (charged > 0) {
      await env.DB.prepare("insert into cloud_mac_sessions (session_id, instance_id, user_id, created_at, ended_at, end_reason, cost_micros, upkeep) values (?, ?, ?, ?, ?, 'drive_save', ?, 1) on conflict (session_id) do nothing")
        .bind(`save:${instanceId}:${typeof drive?.version === "number" ? drive.version : now}`, instanceId, row.user_id, now, now, charged).run();
    }
    if (row.mac_state === "queued" && !row.mac_session_id) {
      waitUntil?.(retryHeldStart(env, row, now).catch((error: unknown) => {
        reportCloudFailure("cloud.mac_retry_from_webhook_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" }, "cloud-mac");
      }));
    }
    return;
  }
  if (type === "drive.deleted") {
    const read = await macCall(env, "GET", `/labels/${encodeURIComponent(row.mac_label ?? macLabelOf(env, instanceId))}`, undefined, undefined, MAC_WEBHOOK_READ_MS);
    const macs = read.body?.macs && typeof read.body.macs === "object" ? read.body.macs as Record<string, unknown> : null;
    // Only plain evidence: the label is unknown (404), or its answer names a drive field that is empty. Any other
    // shape keeps the drive (a wrong "lost" would refuse every start of a healthy one); the next start shows the truth.
    const gone = read.status === 404 || (read.status === 200 && macs != null && Object.hasOwn(macs, "drive") && macs.drive == null);
    if (!gone) return;
    await env.DB.prepare("update cloud_computers set mac_start_failed = 'drive_lost', mac_state = 'stopped', mac_state_at = ? where instance_id = ? and mac_session_id is null").bind(now, instanceId).run();
    reportCloudFailure("cloud.mac_drive_lost", { instanceId }, "cloud-mac");
    return;
  }
  const reason = `webhook_${type.replace(/[^a-z_.]/g, "").slice(0, 24)}`;
  if (type === "mac.ending_soon") {
    if (typeof named?.id !== "string" || named.id !== row.mac_session_id) return;
    const why = webhookEndReason(data);
    if (why === "time_limit") {
      waitUntil?.(syncAndExtendMac(env, row, now, reason).catch((error: unknown) => {
        reportCloudFailure("cloud.mac_extend_from_webhook_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" }, "cloud-mac");
      }));
    } else if (why === "spend_cap" || why === "credit") {
      const alert = sendOwnerAlert(env, {
        key: `nomac_mac_ending:${why}:${named.id}`,
        kind: `nomac_mac_ending_${why}`,
        userId: null,
        subject: why === "credit" ? "DAEX Cloud: a Mac is about to stop for NoMac credit" : "DAEX Cloud: a Mac is about to reach its NoMac spend cap",
        reason: why === "credit"
          ? "NoMac stops a running DAEX Cloud Mac in about 10 minutes because its prepaid credit runs out. Add credit at nomac.app now."
          : "NoMac stops a running DAEX Cloud Mac in about 10 minutes at its spend cap, before its time limit. DAEX sets the cap above the price of the time limit, so check NoMac's price.",
      }, now, waitUntil);
      // After the answer: the email's own send can outlast the 5 s NoMac waits.
      if (waitUntil) waitUntil(alert);
      else await alert;
    }
    return;
  }
  if (type === "mac.ended") {
    // NoMac's session never says why it ended; its `mac.ended` does (`data.reason`). Read with the session, so a start
    // that never became ready is classified by it (`macStateOfSession`).
    const endReason = webhookEndReason(data);
    // An end is final: a late one only closes what is still open (`macObservedStatements`).
    if (session && !isLiveSession(session) && session.id === row.mac_session_id) {
      await env.DB.batch(macObservedStatements(env, row, { ...session, end_reason: session.end_reason ?? endReason }, now, reason));
    }
    // An end the tick or a stop saw first: the reason goes on the person's session row (an upkeep session's reason is
    // its own state), only when it has none.
    if (endReason && session) {
      const statements = [env.DB.prepare("update cloud_mac_sessions set end_reason = coalesce(end_reason, ?) where session_id = ? and instance_id = ? and upkeep = 0")
        .bind(endReason, session.id, instanceId)];
      // A start the tick saw end first reads `unavailable`, as NoMac's session gives no reason: it is put right here,
      // while that start is still the computer's last and DAEX didn't stop it.
      const failed = isLiveSession(session) ? null : macStateOfSession({ ...session, end_reason: endReason }).failed;
      if (failed && failed !== "unavailable") {
        statements.push(env.DB.prepare(`update cloud_computers set mac_start_failed = ?1
          where instance_id = ?2 and mac_session_id is null and mac_state = 'stopped' and mac_start_failed = 'unavailable' and mac_stopped_session_id is not ?3
            and exists (select 1 from cloud_mac_sessions s where s.session_id = ?3 and s.instance_id = ?2 and s.upkeep = 0 and s.ready_at is null
              and not exists (select 1 from cloud_mac_sessions newer where newer.instance_id = ?2 and newer.upkeep = 0 and newer.session_id <> ?3 and newer.created_at >= s.created_at))`)
          .bind(failed, instanceId, session.id));
      }
      await env.DB.batch(statements);
    }
    return;
  }
  if (type !== "mac.ready" || !session || session.state !== "ready") return;
  if (!await moveMacToReady(env, row, session, now, reason)) return;
  // DAEX starts on it after the answer, with the short wait; a longer job, or a worker cut at any line, is the tick's.
  waitUntil?.(bootMac(env, { ...row, mac_state: "running", status: "running" }, session.id, now, MAC_BOOT_READ_WAIT_S).then(() => undefined, (error: unknown) => {
    reportCloudFailure("cloud.mac_boot_from_webhook_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
  }));
}

/**
 * A start DAEX holds, tried again now that the drive it may have waited for is
 * saved (`drive.saved`), rather than at the next tick. The tick's own rules:
 * the switch still reaches the account, and the hour isn't over (the tick ends
 * the start then). A tick that tries at the same time is safe (`startMac`).
 */
async function retryHeldStart(env: CloudEnv, row: ComputerRow, now: number): Promise<void> {
  if (now > macHoldEndsAt(row, now) || !await macReaches(env, row.user_id) || await isCloudBlocked(env, row.user_id)) return;
  await startMac(env, row, now, row.instance_id, { retry: true, reason: "start_watch_retry" });
}

/**
 * A ready session the row still starts (`macReadyStatements`): the row moves
 * to running and onto its price. True when this call moved it. The webhook's
 * `mac.ready`, the start's own watch (`watchMacReady`) and a client's read
 * (`syncMac`) all end here, so a second one changes nothing.
 */
async function moveMacToReady(env: CloudEnv, row: ComputerRow, session: MacSession, now: number, reason: string): Promise<boolean> {
  const statements = macReadyStatements(env, row, session, now, reason);
  if (!statements.length) return false;
  const [move] = await env.DB.batch(statements);
  if ((move?.meta?.changes ?? 0) !== 1) return false;
  // Moved to running here, not by the tick: put it on its price now (Pricing v3's ad price; nothing while that is
  // off), so minute one goes at that price. Its stretch began now, so no whole minute is charged at the old rate.
  // A failed price sync never fails the delivery or the move; the next tick puts it right.
  await syncComputerPrice(env as GravityEnv, { instance_id: row.instance_id, user_id: row.user_id }, now).catch((error: unknown) => {
    reportCloudFailure("cloud.mac_webhook_price_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
  });
  return true;
}

/**
 * How long a start's own watch holds NoMac's read of the new session
 * (`?wait=`). A request's `waitUntil` runs about 30 s past its answer, and
 * the watch's boot needs a few of them, so it is not NoMac's 50.
 */
const MAC_READY_WATCH_S = 20;
/** The watch's boot waits this long on its job; the tick reads a job still running then (`checkBootJob`). */
const MAC_READY_WATCH_BOOT_S = 2;

/**
 * After a start that answered `starting` (in its request's `waitUntil`): one
 * long-polled read of the new session, and a session that turned ready is
 * moved and booted as `mac.ready` would, so a late or lost webhook doesn't
 * leave a ready Mac waiting for the minute's tick. A session that isn't ready
 * by then is the webhook's and the tick's, as before. Never throws.
 */
export async function watchMacReady(env: CloudEnv, instanceId: string): Promise<void> {
  try {
    const started = await env.DB.prepare(`select mac_session_id from cloud_computers where deleted_at is null and mac_session_id is not null
      and (instance_id = ? or (instance_id like 'pending:%' and json_extract(mac_metadata_json, '$.ade_mac_instance_id') = ?)) limit 1`)
      .bind(instanceId, instanceId).first<{ mac_session_id: string | null }>();
    const sessionId = started?.mac_session_id;
    if (!sessionId) return;
    const session = await readSession(env, sessionId, { waitSeconds: MAC_READY_WATCH_S });
    if (session === "unreadable" || !session || session.state !== "ready") return;
    // Read again: the create's adoption (a pending row taking its id) and any stop happened meanwhile.
    const row = await macRowOf(env, instanceId);
    if (!row || row.mac_session_id !== session.id) return;
    const now = Date.now();
    if (!await moveMacToReady(env, row, session, now, "start_watch")) return;
    logCloud("cloud.mac_ready_from_watch", { instanceId });
    await bootMac(env, { ...row, mac_state: "running", status: "running" }, session.id, now, MAC_READY_WATCH_BOOT_S);
  } catch (error) {
    reportCloudFailure("cloud.mac_ready_watch_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
  }
}

/** The account's Macs, stopped (a tester taken off the list). Their drives stay. */
export async function stopAccountMacs(env: CloudEnv, userId: string, now: number): Promise<void> {
  const rows = await withBotLinks(
    env,
    (await env.DB.prepare("select * from cloud_computers where user_id = ? and provider = 'nomac' and deleted_at is null and (mac_session_id is not null or mac_state = 'queued')").bind(userId).all<ComputerRow>()).results ?? [],
  );
  for (const row of rows) {
    await stopMac(env, row, now, "mac_access_removed").catch((error: unknown) => {
      reportCloudFailure("cloud.mac_access_stop_failed", { code: error instanceof CloudProviderError ? error.code : "unknown" }, "cloud-mac");
    });
  }
}

/** Every Mac drive of a deleted account goes (`accountDeletion.ts`). Throws while NoMac still saves one, so the deletion is retried. */
export async function forgetAccountMacs(env: CloudEnv, userId: string, now: number): Promise<void> {
  const rows = (await env.DB.prepare("select * from cloud_computers where user_id = ? and provider = 'nomac'").bind(userId).all<ComputerRow>()).results ?? [];
  for (const row of rows) {
    if (row.deleted_at == null) {
      await deleteMac(env, row, now);
      continue;
    }
    // A closed row keeps its status (`deleted`) and power log: only its label (the drive) goes at NoMac.
    const refused = macLabelDeleteError(await macCall(env, "DELETE", `/labels/${encodeURIComponent(row.mac_label ?? macLabelOf(env, row.instance_id))}`), row.instance_id);
    if (refused) throw refused;
  }
}
