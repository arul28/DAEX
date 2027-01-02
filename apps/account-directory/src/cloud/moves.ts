import {
  CLOUD_FORMER_MACHINE_KEYS_METADATA,
  CLOUD_MACHINE_KEY_METADATA,
  DRAIN_MESSAGES_DETACHED_COMMAND,
  KEEP_AWAKE_STATE_COMMAND,
  MOVE_COPY_STATE_COMMAND,
  MOVE_HOLD_MS,
  MOVE_LOG_TAIL_COMMAND,
  MOVE_OUT_CLEAR_COMMAND,
  MOVE_RECEIVED_COMMAND,
  MOVE_ROOM_COMMAND,
  MOVE_SERVED_COMMAND,
  MOVE_SERVE_PORT,
  MOVE_TRANSFER_TIMEOUT_MS,
  MOVE_UNPAUSE_COMMAND,
  SCOUTS_ARRIVING_COMMAND,
  PROJECTS_LIST_COMMAND,
  adoptScoutsCommand,
  agentWorkOf,
  cloudHoldCommand,
  cloudReleaseHoldCommand,
  formerMachineKeysAfterMove,
  landScoutsCommand,
  leaveScoutsToTakeCommand,
  moveArchiveUrl,
  moveCopyProblem,
  moveCopyStateOf,
  moveFitReadCommand,
  moveFitStartCommand,
  moveOutMarkCommand,
  moveSaveStateCommand,
  pauseAndServeHomeCommand,
  readProjectRoots,
  receiveHomeOnceCommand,
  registerProjectsCommand,
  scoutAdoptionOf,
  stopTakingScoutsCommand,
  FETCH_USED_AGENT_TOOLS_COMMAND,
  startMoveSaveCommand,
  type MoveCopyState,
  type ScoutAdoption,
  type ScoutAdoptionAnswer,
} from "./computerCommands";
import { botLinkLaunched } from "./botComputers";
import { CLOUD_CTO_HOME_METADATA, CLOUD_LANE_METADATA, CLOUD_MOVE_CHAT_PIN_FIELDS, type CloudComputerFeature, type CloudMoveChatPin, type CloudMoveKind, type CloudMoveList, type CloudMoveRecord, type CloudMoveState, type CloudTierId } from "./contract";
import { UNREADABLE_REQUEST_MESSAGE, UUID_PATTERN, badRequest, fail, json, readJson } from "./http";
import {
  COMPUTER_RESIZING_MESSAGE,
  FINAL_JOB_STATES,
  JOB_RECORD_TTL_MS,
  MOVE_WAIT_STEP,
  UNDO_STEP,
  deleteClaimCutoff,
  jobMayStartSql,
  nudgeJob,
  readJob,
  registerJobKind,
  requestJobCancel,
  runCloudJobs,
  runJob,
  type CloudJobDeps,
  type JobContext,
  type JobPatch,
  type JobRow,
  type StepResult,
  tryExecIfRunning,
} from "./jobs";
import { BOT_COMPUTER_BUSY_MESSAGE, MOVE_UNDONE_DELETE_REASON, liveBotLaunchSql, machineLaunchMinVersion, readLaunch, startMachineLaunch } from "./launches";
import { deleteBackupsWithComputer } from "./laneBackups";
import { MOVE_LEAVES_SENTENCE, moveRoomProblem, moveShrinksTo } from "./moveFit";
import { askedSize, cloudSizeFor, cloudSizeForTier, isMeteredStatus, isRestingStatus, sizeFactsOf, sizeKeyOf, smallestSizeWith, utcDay, type CloudSize } from "./plans";
import { CloudProviderError } from "./provider";
import { computerDeviceId, scoutsHomedOn } from "./scoutFacts";
import { hasPendingEdits, movePendingEditsStatements } from "./sessionEditRows";
import { retireRunnerSourceLinkStatement, retireRunnerTargetLinkStatement } from "./runnerMoveFence";
import {
  endFreeWindow,
  handOverQueuedMessagesStatements,
  logCloud,
  moveFreeStatement,
  namesFeature,
  ownedComputer,
  reportCloudFailure,
  statusChangeStatements,
  takeFromDeletes,
  tookPlaceStatement,
  withBotLink,
  type CloudEnv,
  type ComputerRow,
} from "./store";
import { deleteThroughGate } from "./deleteGate";
import { BRAND } from "../../../desktop/src/shared/brand";
import { isUpdateOrRollbackInFlight, readUpdateChannel } from "./updates";
import { PRODUCT_NAME_PATTERN } from "../../../desktop/src/shared/brandNames";

/**
 * A computer moved to the other kind (Standard ↔ Full), run by the server so
 * it needs no ADE app open (`POST /cloud/instances/:id/move`). The provider
 * can't change a computer's type, so a move makes a new computer of the
 * other kind that only signs in (a `machine` launch), copies the old one's
 * home folder into it, registers its projects, deletes the old one and gives
 * the new one its name. The steps, one or two a cron tick (`jobs.ts`):
 *
 *   wait_idle (timing `idle` only) → make → join → wake → fit → save → serve →
 *   receive → copy → register → delete_source → confirm_delete → rename → done
 *
 * `fit` runs only when the new disk is smaller than the old one
 * (`moveFit.ts`): the files are measured on the awake old computer, whose
 * agents still work, against the room on the new one. Such a move saves the
 * chats after it, so a no stops nothing on the old computer.
 *
 * The copy is counted on both ends before anything is deleted
 * (`moveCopyProblem`): an archive that ends early unpacks with exit 0.
 *
 * One computer is charged at a time: the new one runs free until the old one
 * is gone (`moveFreeStatement`), or for good when the move is undone. So it
 * is for an account's first `FREE_MOVES_PER_DAY` moves of a day; a later one
 * runs the same, and charges both.
 *
 * The chats' save runs beside the making: `make` starts it in the background
 * on a running old computer (`startMoveSaveCommand`), `join` notes its end
 * while it waits, and `save` waits for it, so the copy starts only once both
 * are done. One after the other they took about 1.5 minutes each.
 *
 * Until the old computer is deleted, a failure (or a cancel, before the copy
 * starts) lets the old computer's ADE start again and deletes the new one.
 * The old computer is never deleted before the copy is in, and the new one
 * never once the old one is gone: what was copied may be all there is.
 *
 * A message the person sends to the lane's chats from `make` on waits in the
 * account's queue (`chatMessages.ts`): the old computer neither wakes for it
 * nor takes it (`MOVE_HOLDS_MESSAGES_SQL`), since the move stops its ADE and
 * would cut the turn. A send straight to the old computer, from a device that
 * doesn't know of the move, goes there too: the move marks the running old
 * computer with its hold (`moveOutMarkCommand`), so its ADE refuses the send
 * with `computer_moving` and the sender queues it. Once the new computer has
 * the lane (`register`) the held messages are its own and it sends them
 * (`handOverHeldMessages`), and a later send goes straight there
 * (`moveMessageRouteOf`). A move that fails or is cancelled before that
 * leaves them to the old computer (`sendHeldOnSource`) and clears its mark.
 *
 * A computer that is home to a DAEX Scout (its own, or one the person moved
 * onto it) takes the Scout along (`MoveFacts.scouts`). Such a move also copies
 * the Scouts' part of DAEX's data, onto a new computer whose DAEX is held down
 * until the copy is checked, and has one more step after `register`:
 *
 *   … copy → register → handoff → delete_source → …
 *
 * `handoff` runs `ade cloud adopt-scouts` on the new computer. It opens what
 * arrived, registers the Scouts' wakes for the new computer, and only then
 * writes their homes. The old computer is deleted only once no live Scout's
 * home names it. An undo after that first takes the homes back
 * (`takeScoutsBack`). The held messages are handed over once the Scouts live
 * on the new computer.
 *
 * From `join` to `handoff` such a move's steps carry a name of their own on
 * the row (`scoutStepName`): a server older than this one doesn't know them,
 * so after a rollback it undoes the move instead of copying the computer
 * without its Scouts and deleting it.
 */

export const MOVE_JOB_KIND = "move";

/** The person's sentences when a move refuses. */
const SERVER_MOVE_UNAVAILABLE = "server_move_unavailable";
const SERVER_MOVE_UNAVAILABLE_MESSAGE = "Moving a computer from here needs the next DAEX update. Try again after it ships.";

/** How long each wait may last before the move gives up. */
const IDLE_WAIT_MAX_MS = 24 * 60 * 60_000;
const JOIN_WAIT_MAX_MS = 60 * 60_000;
const WAKE_WAIT_MAX_MS = 10 * 60_000;
/** The measure ends itself after 10 minutes (`moveFitStartCommand`). */
const FIT_WAIT_MAX_MS = 12 * 60_000;
/** How long the copy's two counts may take to read once the pull ended. */
const VERIFY_WAIT_MAX_MS = 5 * 60_000;
const DELETE_CONFIRM_MAX_MS = 3 * 60_000;
/** How long the new computer's DAEX may take to answer again once the Scouts' data is in. */
const LAND_WAIT_MAX_MS = 10 * 60_000;
/** How long the Scouts' handoff may go on being tried before the move is undone. */
const HANDOFF_WAIT_MAX_MS = 15 * 60_000;
/** New computers an account's moves make a UTC day that run free beside the old one: a start and a cancel, over and over, is no free computer. */
const FREE_MOVES_PER_DAY = 3;
const DELETE_TRIES = 3;
/** How often each wait looks again. */
const IDLE_POLL_MS = 12_000;
const JOIN_POLL_MS = 10_000;
const APPROVAL_POLL_MS = 5_000;
const WAKE_POLL_MS = 10_000;
const FIT_POLL_MS = 5_000;
const COPY_POLL_MS = 15_000;
const VERIFY_POLL_MS = 5_000;
const DELETE_RETRY_MS = 30_000;
const DELETE_CONFIRM_POLL_MS = 10_000;
const SCOUTS_POLL_MS = 5_000;
/** Every command the move runs on a computer is bounded. */
const EXEC_MS = 60_000;
const SHORT_EXEC_MS = 30_000;
/** How long the copy waits for a save started beside the making, from its start; then it goes on with a warning. */
const SAVE_WAIT_MAX_MS = 2 * 60_000;
const SAVE_POLL_MS = 5_000;
/** The signed link to the old computer's files: long enough for the longest copy. */
const SERVE_LINK_TTL_S = 3_600;

/** A computer's launch still running on it: a move would race its setup. */
const LAUNCH_BUSY_STATES = ["making", "joining", "needs_approval", "joined", "waiting_for_sign_in", "running"];
const LAUNCH_BUSY_WINDOW_MS = 2 * 60 * 60_000;
/** The steps a cancel may still stop: nothing of the old computer is paused yet. */
const CANCELLABLE_STEPS: ReadonlySet<string> = new Set([MOVE_WAIT_STEP, "make", "join", "wake", "fit", "save"]);
/**
 * The steps in which a live move holds the messages sent to its old
 * computer: from the making (the save stops the turns) until the new
 * computer has the lane. While it waits for the agent (`wait_idle`) nothing
 * is held: the old computer is the lane's as before.
 */
const HOLDING_STEPS: ReadonlySet<string> = new Set(["make", "join", "wake", "fit", "save", "serve", "receive", "copy", "register", "handoff"]);
/** The steps that run beside both computers: the new one's time is free (`keepTargetFree`). */
const TARGET_FREE_STEPS: ReadonlySet<string> = new Set(["join", "wake", "fit", "save", "serve", "receive", "copy", "handoff"]);
/** The steps that need the new computer there: without it the move is over, before the old one is touched any further (`join` reads why from its launch). */
const TARGET_STEPS: ReadonlySet<string> = new Set(["wake", "fit", "save", "serve", "receive", "copy", "register", "handoff", "delete_source"]);
/** The steps after `register` (and `handoff`): the lane is on the new computer, which takes the messages. */
const LANDED_STEPS: ReadonlySet<string> = new Set(["delete_source", "confirm_delete", "rename"]);
/** The steps a move that takes Scouts along names its own way (the head comment says why). */
const SCOUT_STEPS: ReadonlySet<string> = new Set(["join", "wake", "fit", "save", "serve", "receive", "copy", "register", "handoff"]);
const SCOUT_STEP_PREFIX = "scouts_";
const scoutStepName = (step: string): string => (SCOUT_STEPS.has(step) ? `${SCOUT_STEP_PREFIX}${step}` : step);
/** The step a row's name stands for, whichever kind of move it is. */
const moveStepOf = (step: string): string => (step.startsWith(SCOUT_STEP_PREFIX) ? step.slice(SCOUT_STEP_PREFIX.length) : step);
/** The newest records `GET /cloud/moves` answers. */
const LIST_LIMIT = 20;
const LIST_FINISHED_MS = 24 * 60 * 60_000;

type MoveParams = {
  to: CloudMoveKind;
  /** The new computer's size. */
  type: "default" | "vm";
  cpu: number;
  memoryGb: number;
  timing: "now" | "idle";
  save: boolean;
  /** The agent's size request the move answers, as the client sent it (`CloudMoveRequest.requestId`); none when absent. */
  request?: MoveChatRequest | null;
};

/** The size request a move answers: its client tells that chat how the move ended. */
type MoveChatRequest = { requestId: string; requestedByChat: string; requestedByChatPin: CloudMoveChatPin };

const CHAT_REQUEST_ID_MAX = 200;
const CHAT_PIN_TEXT_MAX = 1024;

const shortText = (value: unknown, max: number): string | null => {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= max ? text : null;
};

/**
 * The size request a move answers, from a start's body or a stored record:
 * its ids and the chat's pin cut to its short text fields. Null when any is
 * missing: the move goes on, and nobody is told.
 */
function moveChatRequestOf(raw: { requestId?: unknown; requestedByChat?: unknown; requestedByChatPin?: unknown } | null | undefined): MoveChatRequest | null {
  const requestId = shortText(raw?.requestId, CHAT_REQUEST_ID_MAX);
  const requestedByChat = shortText(raw?.requestedByChat, CHAT_REQUEST_ID_MAX);
  const given = raw?.requestedByChatPin;
  if (!requestId || !requestedByChat || !given || typeof given !== "object" || Array.isArray(given)) return null;
  const pin: CloudMoveChatPin = {};
  for (const field of CLOUD_MOVE_CHAT_PIN_FIELDS) {
    const value = shortText((given as Record<string, unknown>)[field], CHAT_PIN_TEXT_MAX);
    if (value) pin[field] = value;
  }
  return pin.kind ? { requestId, requestedByChat, requestedByChatPin: pin } : null;
}

type MoveFacts = {
  /** The new computer's name until it takes the old one's. */
  targetName?: string;
  /** The projects on the old computer, read before it is paused. */
  projects?: string[];
  /** Whether the old computer was asleep when the move began (nothing running to stop). */
  sourceWasAsleep?: boolean;
  wakeAskedAt?: number;
  /** Set before the pause: an undo lets the old computer's ADE start again. */
  pausedAt?: number;
  sourceHeld?: boolean;
  /** Set before the old computer was marked as moving (`moveOutMarkCommand`): an undo clears the mark. */
  sourceMarked?: boolean;
  /** The chats' save, started in the background while the new computer is made, and when its end was read. */
  saveStartedAt?: number;
  saveEndedAt?: number;
  copyStartedAt?: number;
  transferMs?: number;
  /** The new disk is smaller than the old one, so the files are measured before anything stops (`fit`). */
  shrinks?: boolean;
  /** The serve counts what it sends (a serve a server before the count started doesn't): the copy is checked. */
  counted?: boolean;
  /** When the pull was first read as ended well: its counts are waited for from here. */
  copyEndedAt?: number;
  deleteTries?: number;
  /** A Scout lives on the old computer: its data and its home go along (the head comment). Decided in `make`. */
  scouts?: boolean;
  /** Managed folders and workspace metadata only travel with their borrowed computer. */
  runner?: boolean;
  /** The device the old computer signed in as, for the Scouts whose home names only that: its account row goes with the computer. */
  sourceDeviceId?: string | null;
  /** Set before the new computer is asked to take the Scouts over: an undo takes back what it took. */
  handoffAt?: number;
  /** Set once an undo knows which computer they live on after all, or gives up on it (the old one): until then it holds the messages (`undoHolds`). */
  scoutsOn?: "source" | "target";
  /** When the move ended with a Scout left on the old computer that came there during it, and may live there on (`bringLateScouts`). */
  scoutsStayedAt?: number;
  /** What didn't go quite right, for the end's sentence and the log. */
  warnings?: string[];
};

const kindLabel = (to: CloudMoveKind): string => (to === "full" ? "full computer" : "standard computer");
const typeOf = (to: CloudMoveKind): "default" | "vm" => (to === "full" ? "vm" : "default");

function paramsOf(job: Pick<JobRow, "params_json">): MoveParams {
  const raw = (job.params_json ? JSON.parse(job.params_json) : {}) as Partial<MoveParams>;
  const to: CloudMoveKind = raw.to === "standard" ? "standard" : "full";
  return {
    to,
    type: raw.type === "vm" || raw.type === "default" ? raw.type : typeOf(to),
    cpu: typeof raw.cpu === "number" ? raw.cpu : 2,
    memoryGb: typeof raw.memoryGb === "number" ? raw.memoryGb : 4,
    timing: raw.timing === "idle" ? "idle" : "now",
    save: raw.save !== false,
    request: moveChatRequestOf(raw.request),
  };
}

function factsOf(job: Pick<JobRow, "facts_json">): MoveFacts {
  try {
    return (job.facts_json ? JSON.parse(job.facts_json) : {}) as MoveFacts;
  } catch {
    return {};
  }
}

const withFacts = (job: JobRow, patch: Partial<MoveFacts>): string => JSON.stringify({ ...factsOf(job), ...patch });
const sourceNameOf = (job: JobRow): string => job.source_name || job.source_instance_id || "the computer";
const sizeOf = (params: MoveParams): CloudSize | null => cloudSizeFor(params.type, params.cpu, params.memoryGb);

/* ---- The record ---- */

function saveStateOf(facts: MoveFacts, finished: boolean): CloudMoveRecord["saveState"] {
  if (facts.saveEndedAt != null) return facts.warnings?.includes("save") ? "warning" : "done";
  return facts.saveStartedAt != null && !finished ? "running" : null;
}

export function moveRecordOf(job: JobRow): CloudMoveRecord {
  const params = paramsOf(job);
  const facts = factsOf(job);
  const finished = job.state === "done" || job.state === "failed" || job.state === "cancelled";
  return {
    moveId: job.job_id,
    sourceInstanceId: job.source_instance_id ?? "",
    sourceName: sourceNameOf(job),
    targetInstanceId: job.target_instance_id,
    to: params.to,
    ...sizeFactsOf(sizeOf(params)),
    state: job.state as CloudMoveState,
    step: moveStepOf(job.step),
    message: job.message ?? "",
    approvalUrl: job.state === "needs_approval" ? job.approval_url : null,
    error: job.state === "failed" ? job.error : null,
    sourceDeleted: job.source_deleted == null ? null : job.source_deleted === 1,
    targetMachineKey: job.target_machine_key,
    sourceMachineKey: job.source_machine_key,
    projects: facts.projects ?? [],
    cancellable: !finished && job.cancel_requested_at == null && CANCELLABLE_STEPS.has(moveStepOf(job.step)),
    saveState: saveStateOf(facts, finished),
    copyStarted: facts.pausedAt != null,
    timing: params.timing,
    ...(params.request ?? {}),
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

/* ---- The lane's messages while it moves ---- */

const quoted = (steps: ReadonlySet<string>) => [...steps].map((step) => `'${step}'`).join(", ");

/**
 * SQL: a move of the computer holds its queued messages (the queue's computer
 * routes list none and claim none): a live one, or an undo that still brings
 * its Scouts back (`undoHolds`; with the old computer gone nobody asks for
 * them). Tied to the outer `cloud_chat_messages` row, so it binds nothing.
 */
export const MOVE_HOLDS_MESSAGES_SQL = `exists (select 1 from cloud_jobs j where j.kind = '${MOVE_JOB_KIND}'
  and j.user_id = cloud_chat_messages.user_id and j.source_instance_id = cloud_chat_messages.instance_id
  and ((j.state not in (${quoted(FINAL_JOB_STATES)}) and j.step in (${quoted(new Set([...HOLDING_STEPS].flatMap((step) => [step, scoutStepName(step)])))}))
    or (j.step = '${UNDO_STEP}' and json_extract(j.facts_json, '$.handoffAt') is not null and json_extract(j.facts_json, '$.scoutsOn') is null)))`;

/**
 * Whether an undo holds the messages too: nobody knows yet which computer they
 * are for. While it brings back Scouts the new computer may have, or while the
 * old computer is gone and the new one, with the only copy, isn't ready for
 * them (`keepTarget`). Any other undo leaves the old computer at work.
 */
const undoHolds = ({ handoffAt, scoutsOn, copyStartedAt }: MoveFacts, sourceThere: boolean): boolean =>
  scoutsOn == null && (handoffAt != null || (copyStartedAt != null && !sourceThere));

/**
 * Where the newest move from a computer sends its messages: held, with the
 * size the move lands on (null when its params name none ADE offers), or on
 * to the computer it moved to. A Scout may live on an old computer that is
 * still there (`source`): `ended` once the move is over, and
 * `scoutsStayedAt` as in `MoveFacts`.
 */
export type MoveMessageRoute =
  | { kind: "held"; size: CloudSize | null }
  | { kind: "moved"; targetInstanceId: string; source: { ended: boolean; scoutsStayedAt: number | null } | null };

/**
 * The newest move from this computer (by its id, or by its account key once
 * its row is gone), as the queue reads it: `held` while the move holds its
 * messages (`HOLDING_STEPS`, `undoHolds`), `moved` once the new computer has
 * the lane (the move's last steps, after it ended well, also when the old
 * computer was kept, and after a failure that came once the old one was
 * deleted, or that left its Scouts on the new one), null with no move, while
 * it waits for the agent, or after it failed or was cancelled (the old
 * computer has the lane). A record lasts a week.
 */
export async function moveMessageRouteOf(
  env: CloudEnv,
  userId: string,
  from: { instanceId: string | null; machineKey: string | null },
): Promise<MoveMessageRoute | null> {
  if (!from.instanceId && !from.machineKey) return null;
  const job = await env.DB.prepare(`
    select state, step, target_instance_id, source_deleted, params_json, facts_json,
      exists (select 1 from cloud_computers s where s.instance_id = cloud_jobs.source_instance_id and s.deleted_at is null) as source_there
    from cloud_jobs
    where user_id = ? and kind = ? and (source_instance_id = ? or (? is not null and lower(source_machine_key) = lower(?)))
    order by created_at desc limit 1
  `).bind(userId, MOVE_JOB_KIND, from.instanceId, from.machineKey, from.machineKey)
    .first<Pick<JobRow, "state" | "step" | "target_instance_id" | "source_deleted" | "params_json" | "facts_json"> & { source_there: number }>();
  if (!job) return null;
  const live = !FINAL_JOB_STATES.has(job.state);
  const facts = factsOf(job);
  if (live ? HOLDING_STEPS.has(moveStepOf(job.step)) : job.step === UNDO_STEP && job.source_deleted !== 1 && undoHolds(facts, job.source_there === 1)) {
    return { kind: "held", size: sizeOf(paramsOf(job)) };
  }
  if (job.target_instance_id && ((live && LANDED_STEPS.has(job.step)) || job.state === "done" || job.source_deleted === 1 || facts.scoutsOn === "target")) {
    const source = job.source_there === 1 && job.source_deleted !== 1 ? { ended: !live && job.step !== UNDO_STEP, scoutsStayedAt: facts.scoutsStayedAt ?? null } : null;
    return { kind: "moved", targetInstanceId: job.target_instance_id, source };
  }
  return null;
}

/** Whether the queue holds a message for this computer to send. */
async function hasQueuedMessages(env: CloudEnv, userId: string, instanceId: string): Promise<boolean> {
  const row = await env.DB.prepare("select 1 as n from cloud_chat_messages where user_id = ? and instance_id = ? and via_launch = 0 and state = 'queued' limit 1")
    .bind(userId, instanceId).first<{ n: number }>();
  return row != null;
}

/**
 * The new computer has the lane: the messages the move held for the old
 * one are its own to send (`handOverQueuedMessagesStatements`), and its ADE
 * is asked to send them now. Safe to run again: `register` hands them over,
 * and the move's end again, for one sent in between.
 */
async function handOverHeldMessages(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<void> {
  const from = job.source_instance_id;
  const to = job.target_instance_id;
  if (!from || !to) return;
  const [moved, cut] = await env.DB.batch(handOverQueuedMessagesStatements(env, { userId: job.user_id, fromInstanceId: from, toInstanceId: to, now: ctx.now }));
  const count = moved?.meta?.changes ?? 0;
  const cutCount = cut?.meta?.changes ?? 0;
  if (count || cutCount) logCloud("cloud.move_messages_handed_over", { jobId: job.job_id, count, cut: cutCount });
  // Asked whenever some wait, so a run that died between the hand-over and the ask asks on its next try. The same ask
  // does what clients changed on its sessions meanwhile.
  if (count || await hasQueuedMessages(env, job.user_id, to) || (job.target_machine_key && await hasPendingEdits(env, job.user_id, job.target_machine_key))) await tryExec(ctx, to, DRAIN_MESSAGES_DETACHED_COMMAND, SHORT_EXEC_MS);
}

/**
 * A move that stopped before the new computer had the lane (it failed or was
 * cancelled): the old computer still has it, so the messages the move held
 * are its own again. Its running ADE is asked to send them (one the move
 * paused starts again and sends them by itself). An asleep one keeps them
 * for its next wake.
 */
async function sendHeldOnSource(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<void> {
  const source = await sourceOf(env, job);
  if (!source || !(await hasQueuedMessages(env, job.user_id, source.instance_id))) return;
  const instance = await ctx.provider.getInstance(source.instance_id).catch(() => null);
  const asked = instance?.status === "running" && (await tryExec(ctx, source.instance_id, DRAIN_MESSAGES_DETACHED_COMMAND, SHORT_EXEC_MS)) != null;
  logCloud("cloud.move_messages_returned", { jobId: job.job_id, asked, status: instance?.status ?? "unknown" });
}

/* ---- The steps ---- */

const copyingMessage = (job: JobRow, to: CloudMoveKind) => `Copying ${sourceNameOf(job)}'s files to the new ${kindLabel(to)}…`;

/** The old computer's row, or null when it left the account mid-move (`SOURCE_GONE`). */
async function sourceOf(env: CloudEnv, job: JobRow): Promise<ComputerRow | null> {
  return job.source_instance_id ? await ownedComputer(env, job.user_id, job.source_instance_id) : null;
}

/** The `CLOUD_COMPUTER_FEATURES` entry of a DAEX that hands a Scout over and takes one. */
const SCOUT_MOVE_FEATURE: CloudComputerFeature = "scout_move";

const SOURCE_GONE: StepResult = { kind: "fail", error: "it's no longer on your account." };
const SCOUTS_NEED_UPDATE = `its DAEX is too old to move a ${BRAND.BOT_NOUN} along. Update DAEX on it first, then try again.`;
const TARGET_GONE: StepResult = { kind: "fail", error: "the new computer is gone." };

const targetOf = async (env: CloudEnv, job: JobRow): Promise<ComputerRow | null> =>
  job.target_instance_id ? await ownedComputer(env, job.user_id, job.target_instance_id) : null;

/** A command on a computer, its answer or null when it couldn't run (the caller decides what that means). */
async function tryExec(ctx: JobContext, instanceId: string, command: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string } | null> {
  try {
    return await ctx.provider.exec(instanceId, command, timeoutMs);
  } catch (error) {
    logCloud("cloud.move_exec_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return null;
  }
}

/** The old computer's hold on sleep and its mark as moving, from the making on: both expire by themselves. */
const holdSourceCommand = () => `${cloudHoldCommand("move", MOVE_HOLD_MS)}\n${moveOutMarkCommand(MOVE_HOLD_MS)}`;

/** Lets the old computer go on as before: its hold and its mark go (its ADE takes chat sends again). */
const releaseSourceCommand = () => `${cloudReleaseHoldCommand("move")}\n${MOVE_OUT_CLEAR_COMMAND}`;

/**
 * Starts the chats' save on the running old computer, in the background, so
 * it runs while the new computer is made. The hold goes first: once its turns
 * stop, its own brain must not sleep it before the pause. False when it
 * couldn't start.
 */
async function startSave(job: JobRow, ctx: JobContext): Promise<boolean> {
  const ran = await tryExec(ctx, job.source_instance_id!, `${holdSourceCommand()}\n${startMoveSaveCommand(job.job_id)}`, SHORT_EXEC_MS);
  return ran != null && /started/.test(ran.stdout);
}

/** The facts with the save's end: when it was read, and a warning when it failed. */
const savedFacts = (facts: MoveFacts, now: number, ok: boolean): MoveFacts =>
  ({ ...facts, saveEndedAt: now, warnings: ok ? facts.warnings : [...(facts.warnings ?? []), "save"] });

/** Reads the save started beside the making: its state, and the facts to write once it ended (else null). */
async function readSave(job: JobRow, ctx: JobContext, facts: MoveFacts): Promise<{ state: MoveCopyState; ended: MoveFacts | null }> {
  const read = await tryExec(ctx, job.source_instance_id!, moveSaveStateCommand(job.job_id), SHORT_EXEC_MS);
  // Unreadable reads as still running: the save step's wait ends it.
  const state: MoveCopyState = read ? moveCopyStateOf(read.stdout) : { kind: "running" };
  return { state, ended: state.kind === "exited" ? savedFacts(facts, ctx.now, state.code === 0) : null };
}

async function waitIdle(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const source = await sourceOf(env, job);
  if (!source) return SOURCE_GONE;
  const next: StepResult = { kind: "next", step: "make", patch: { state: "making", message: `Making the new ${kindLabel(params.to)}…` } };
  const instance = await ctx.provider.getInstance(source.instance_id);
  if (instance.status !== "running") return next;
  const read = await tryExec(ctx, source.instance_id, KEEP_AWAKE_STATE_COMMAND, SHORT_EXEC_MS);
  // Unreadable counts as busy, as the desktop's own wait reads it.
  if (read && agentWorkOf(read.stdout) === "idle") return next;
  if (ctx.now - job.created_at > IDLE_WAIT_MAX_MS) return { kind: "fail", error: "the agent didn't finish within a day. Move it now, or try again later." };
  return { kind: "wait", delayMs: IDLE_POLL_MS };
}

/**
 * Whether a move's new computer is one of the account's free ones of its day:
 * fewer than `FREE_MOVES_PER_DAY` were made by its moves before it. Counted by
 * the computers, in the order their rows were written (`rowid`; a row's id
 * changes when it is adopted, and its time is read before the write): a move
 * that still waits, or never made one, takes no place, and one made later
 * changes nothing here.
 */
async function runsTargetFree(env: CloudEnv, target: ComputerRow): Promise<boolean> {
  const before = await env.DB.prepare(`
    select count(*) as n from cloud_computers t where t.user_id = ? and t.created_at >= ?
      and t.rowid < (select rowid from cloud_computers where instance_id = ?)
      and exists (select 1 from cloud_jobs j where j.user_id = t.user_id and j.kind = ? and (j.target_instance_id = t.instance_id or j.target_launch_id = t.request_id))
  `).bind(target.user_id, Date.parse(`${utcDay(target.created_at)}T00:00:00Z`), target.instance_id, MOVE_JOB_KIND).first<{ n: number }>();
  return (before?.n ?? 0) < FREE_MOVES_PER_DAY;
}

/**
 * One computer is charged at a time: the new one's time is free from its
 * start until the old one is gone (`chargeTarget`). Asked for at each step
 * until then, as its meter may start later than its making (the provider was
 * still booting it). Never in the move's way.
 */
async function keepTargetFree(env: CloudEnv, job: JobRow, target: ComputerRow | null, now: number): Promise<void> {
  try {
    const free = target && moveFreeStatement(env, target, now);
    if (free && await runsTargetFree(env, target)) await free.run();
  } catch (error) {
    reportCloudFailure("cloud.move_free_time_failed", { jobId: job.job_id, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** The old computer is gone, or stays for its person to delete: the new one is charged from here. */
async function chargeTarget(env: CloudEnv, job: JobRow, now: number): Promise<void> {
  const target = await targetOf(env, job);
  if (target) await endFreeWindow(env, target, now);
}

const computerAddress = (row: ComputerRow, key: string | null = null) => ({ instanceId: row.instance_id, machineKey: row.machine_key ?? key });

/** The DAEX there last reported that it can hand a Scout over and take one (`SCOUT_MOVE_FEATURE`), or hasn't reported yet (`wake` reads it again). */
const mayMoveScouts = (row: ComputerRow): boolean => row.ade_version_at == null || namesFeature(row.ade_features, SCOUT_MOVE_FEATURE);

/** The move is over for its new computer: a computer like any other from here, that may be resized, updated or moved on. */
const moveEndedStatement = (env: CloudEnv, targetId: string): D1PreparedStatement =>
  env.DB.prepare("update cloud_computers set moving_from = null where instance_id = ?").bind(targetId);

/** The same for a new computer that has the old one's files: the old one's chats live there now (`chatsOnLiveComputers`), however the old one went. */
const tookPlaceStatements = (env: CloudEnv, job: JobRow, targetId: string, now: number): D1PreparedStatement[] => [
  ...(job.source_instance_id ? [tookPlaceStatement(env, { sourceId: job.source_instance_id, targetId, userId: job.user_id }, now)] : []),
  moveEndedStatement(env, targetId),
];

async function make(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const source = await sourceOf(env, job);
  if (!source) return SOURCE_GONE;
  const size = sizeOf(params);
  if (!size || !job.target_launch_id) return { kind: "fail", error: "that size isn't one DAEX Cloud offers." };
  // Its disk may still be growing, which restarts it: allowed while the move waited for its agents, and refused from this step on.
  if (source.disk_reserved_at != null) return { kind: "wait", delayMs: JOIN_POLL_MS };
  const instance = await ctx.provider.getInstance(source.instance_id);
  const moveDiskGb = moveShrinksTo(source, size);
  let facts: MoveFacts = { ...factsOf(job), runner: Boolean(source.runner_lane_id || source.runner_chat_id), shrinks: moveDiskGb != null };
  if (facts.scouts == null) {
    const scouts = source.bot_id != null || ((await scoutsHomedOn(env, job.user_id, computerAddress(source, job.source_machine_key)))?.length ?? 0) > 0;
    if (scouts && !mayMoveScouts(source)) return { kind: "fail", error: SCOUTS_NEED_UPDATE, refused: true };
    facts = { ...facts, scouts, ...(scouts ? { sourceDeviceId: await computerDeviceId(env, job.user_id, computerAddress(source, job.source_machine_key).machineKey) } : {}) };
    await ctx.save({ facts_json: JSON.stringify(facts) });
  }
  // The chats' save starts now, beside the making, on a running old computer. It stops the turns that run, so a
  // move whose files may not fit after all (`fit`), or whose new DAEX may not take a Scout (`wake`), saves later and
  // only marks the computer.
  if (params.save && !facts.shrinks && !facts.scouts && instance.status === "running" && facts.saveStartedAt == null) {
    // Noted before the ask: an undo then releases the hold and the mark even if its answer is lost.
    facts = { ...facts, sourceHeld: true, sourceMarked: true };
    await ctx.save({ facts_json: JSON.stringify(facts) });
    if (await startSave(job, ctx)) {
      facts = { ...facts, saveStartedAt: ctx.now };
      await ctx.save({ facts_json: JSON.stringify(facts) });
    }
  } else if (instance.status === "running" && !facts.sourceMarked) {
    // No save to start: the running old computer is only marked, so its ADE refuses direct sends from now on.
    facts = { ...facts, sourceMarked: true };
    await ctx.save({ facts_json: JSON.stringify(facts) });
    await tryExec(ctx, source.instance_id, moveOutMarkCommand(MOVE_HOLD_MS), SHORT_EXEC_MS);
  }
  const sourceKey = job.source_machine_key ?? instance.metadata[CLOUD_MACHINE_KEY_METADATA] ?? null;
  // The lane moves with its computer: pickers, the dashboard and a later delete read it from here with no wake.
  const metadata: Record<string, string> = {};
  for (const key of Object.values(CLOUD_LANE_METADATA)) {
    const value = instance.metadata[key];
    if (typeof value === "string" && value) metadata[key] = value;
  }
  // A CTO's computer from before Scouts stays one. (A Scout's own name for its computer is the server's to write: `createComputer`.)
  if (instance.metadata[CLOUD_CTO_HOME_METADATA]) metadata[CLOUD_CTO_HOME_METADATA] = instance.metadata[CLOUD_CTO_HOME_METADATA];
  metadata.ade_moved_from = source.instance_id;
  metadata.ade_move_id = job.job_id;
  metadata.ade_made_by = "person";
  const formerKeys = formerMachineKeysAfterMove(instance.metadata, sourceKey);
  if (formerKeys) metadata[CLOUD_FORMER_MACHINE_KEYS_METADATA] = formerKeys;
  const targetName = facts.targetName ?? `${sourceNameOf(job).slice(0, 40)} (${params.to === "full" ? "Full" : "Standard"})`;
  const answer = await startMachineLaunch(env, job.user_id, {
    launchId: job.target_launch_id,
    size,
    name: targetName,
    channel: readUpdateChannel(source.channel),
    moveFromInstanceId: source.instance_id,
    moveDiskGb,
    metadata,
  }, {
    provider: ctx.provider,
    now: ctx.now,
    createComputer: ctx.deps.createComputer,
  });
  const body = await answer.json().catch(() => null) as { instanceId?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  if (answer.status === 409 && body?.error?.code === "create_in_progress") return { kind: "wait", delayMs: JOIN_POLL_MS };
  if (!answer.ok) {
    const why = typeof body?.error?.message === "string" ? body.error.message : "DAEX Cloud couldn't make the new computer.";
    return { kind: "fail", error: why };
  }
  const instanceId = typeof body?.instanceId === "string" ? body.instanceId : null;
  if (!instanceId) return { kind: "wait", delayMs: JOIN_POLL_MS };
  await keepTargetFree(env, job, await ownedComputer(env, job.user_id, instanceId), Date.now());
  return {
    kind: "next",
    step: "join",
    patch: {
      target_instance_id: instanceId,
      state: "joining",
      message: `Signing in the new ${kindLabel(params.to)}…`,
      facts_json: JSON.stringify({ ...facts, targetName, sourceWasAsleep: !isMeteredStatus(source.status) }),
    },
  };
}

async function join(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  // The save beside the making: its end is noted while the new computer signs in, so the record shows it done.
  const facts = factsOf(job);
  const saved = facts.saveStartedAt != null && facts.saveEndedAt == null ? (await readSave(job, ctx, facts)).ended : null;
  const savePatch = saved ? { facts_json: JSON.stringify(saved) } : {};
  const launch = job.target_launch_id ? await readLaunch(env, job.target_launch_id) : null;
  if (!launch) return { kind: "fail", error: "the new computer's launch is gone." };
  if (launch.state === "failed" || launch.state === "cancelled") return { kind: "fail", error: "the new computer didn't sign in." };
  const started = job.step_started_at ?? job.created_at;
  if (ctx.now - started > JOIN_WAIT_MAX_MS) return { kind: "fail", error: "the new computer didn't sign in in time." };
  if (launch.state === "needs_approval") {
    return {
      kind: "wait",
      delayMs: APPROVAL_POLL_MS,
      patch: { ...savePatch, state: "needs_approval", approval_url: launch.approval_url, message: "Approve the new computer's sign-in to go on." },
    };
  }
  if (launch.state !== "done") {
    return { kind: "wait", delayMs: JOIN_POLL_MS, patch: { ...savePatch, state: "joining", approval_url: null, message: `Signing in the new ${kindLabel(params.to)}…` } };
  }
  // Signed in: its account key is on its row (the brain wrote it before it reported done).
  const target = await targetOf(env, job);
  if (!target) return TARGET_GONE;
  let machineKey = target.machine_key;
  if (!machineKey) machineKey = (await ctx.provider.getInstance(target.instance_id)).metadata[CLOUD_MACHINE_KEY_METADATA] ?? null;
  if (!machineKey) return { kind: "wait", delayMs: JOIN_POLL_MS, patch: savePatch };
  // Its brain, idle until the copy lands, must not put it to sleep meanwhile.
  await tryExec(ctx, target.instance_id, cloudHoldCommand("move", MOVE_HOLD_MS), SHORT_EXEC_MS);
  return {
    kind: "next",
    step: "wake",
    patch: { ...savePatch, target_machine_key: machineKey, approval_url: null, state: "copying", message: `Getting ${sourceNameOf(job)} ready to copy…` },
  };
}

/** The old computer is awake and its files fit: its chats' save next, or the copy when there is nothing to save. */
function readyToCopy(job: JobRow, params: MoveParams, facts: MoveFacts): StepResult {
  // A save started beside the making is waited for, even when the row read the computer asleep then.
  const save = params.save && (facts.saveStartedAt != null || !facts.sourceWasAsleep);
  const saving = save && facts.saveEndedAt == null;
  return {
    kind: "next",
    step: save ? "save" : "serve",
    patch: { facts_json: JSON.stringify(facts), message: saving ? `Saving ${sourceNameOf(job)}'s chats…` : copyingMessage(job, params.to) },
  };
}

async function wake(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const source = await sourceOf(env, job);
  if (!source) return SOURCE_GONE;
  const facts = factsOf(job);
  const started = job.step_started_at ?? ctx.now;
  // An update restarts it, which would cut the copy: waited out like a boot.
  if (isUpdateOrRollbackInFlight(source)) {
    if (ctx.now - started > WAKE_WAIT_MAX_MS) return { kind: "fail", error: "it was still updating. Try again when its update is done.", refused: true };
    return { kind: "wait", delayMs: WAKE_POLL_MS, patch: { message: `Waiting for ${sourceNameOf(job)}'s update…` } };
  }
  const instance = await ctx.provider.getInstance(source.instance_id);
  if (instance.status !== source.status) {
    const statements = statusChangeStatements(env, source, instance.status, ctx.now, "move");
    if (statements.length) await env.DB.batch(statements);
  }
  if (instance.status === "running") {
    if (facts.scouts) {
      // Read before anything on the old computer is stopped. A computer that just started may still have to report.
      const target = await targetOf(env, job);
      const older = [source, target].find((row) => row && !namesFeature(row.ade_features, SCOUT_MOVE_FEATURE));
      if (older) {
        if (ctx.now - started <= WAKE_WAIT_MAX_MS) return { kind: "wait", delayMs: WAKE_POLL_MS };
        return { kind: "fail", refused: true, error: older === source ? SCOUTS_NEED_UPDATE : `the new computer's DAEX can't take a ${BRAND.BOT_NOUN} yet. Try again after the next DAEX update.` };
      }
    }
    // Its own brain must not sleep it before the pause, nor its ADE take a direct send the pause would cut.
    await tryExec(ctx, source.instance_id, holdSourceCommand(), SHORT_EXEC_MS);
    const held: MoveFacts = { ...facts, sourceHeld: true, sourceMarked: true };
    if (!facts.shrinks) return readyToCopy(job, params, held);
    return { kind: "next", step: "fit", patch: { facts_json: JSON.stringify(held), message: `Checking that ${sourceNameOf(job)}'s files fit…` } };
  }
  if (instance.status === "failed") return { kind: "fail", error: "it didn't wake up." };
  if (ctx.now - started > WAKE_WAIT_MAX_MS) return { kind: "fail", error: "it didn't wake up in time." };
  const waking = instance.status === "starting" || instance.status === "waking" || instance.status === "creating";
  if (!waking && facts.wakeAskedAt == null) {
    // A delete holds it (a move from its saved copy, the idle cleanup): a wake now would put work after the save.
    if (!await takeFromDeletes(env, source.instance_id, ctx.now)) return { kind: "fail", error: "it's being deleted." };
    // Noted first: a tick that dies after the ask doesn't ask twice.
    await ctx.save({ facts_json: withFacts(job, { wakeAskedAt: ctx.now }) });
    const status = await ctx.provider.startInstance(source.instance_id, "move");
    const statements = statusChangeStatements(env, source, status, ctx.now, "move");
    if (statements.length) await env.DB.batch(statements);
    return { kind: "wait", delayMs: WAKE_POLL_MS, patch: { facts_json: withFacts(job, { wakeAskedAt: ctx.now }), message: `Waking ${sourceNameOf(job)}…` } };
  }
  return { kind: "wait", delayMs: WAKE_POLL_MS, patch: { message: `Waking ${sourceNameOf(job)}…` } };
}

/**
 * The files against the new computer's free disk, before anything on the old
 * computer is stopped: a no ends the move, whose undo deletes the new
 * computer and leaves the old one as it runs.
 */
async function fit(job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const size = sizeOf(params);
  if (!size) return { kind: "fail", error: "that size isn't one DAEX Cloud offers." };
  const read = (await tryExec(ctx, job.source_instance_id!, moveFitReadCommand(job.job_id), SHORT_EXEC_MS))?.stdout.trim() ?? "";
  if (/^\d+$/.test(read)) {
    const free = (await tryExec(ctx, job.target_instance_id!, MOVE_ROOM_COMMAND, SHORT_EXEC_MS))?.stdout.trim() ?? "";
    const problem = moveRoomProblem(Number(read), /^\d+$/.test(free) ? Number(free) : null, size);
    if (problem) return { kind: "fail", error: problem, code: "files_too_big", refused: true };
    return readyToCopy(job, params, factsOf(job));
  }
  // Never copied unmeasured: the new disk is smaller, and a full one ends in half a home.
  if (read === "failed" || ctx.now - (job.step_started_at ?? ctx.now) > FIT_WAIT_MAX_MS) return { kind: "fail", error: "DAEX couldn't measure its files." };
  // Not started yet, or its marker went with a restart.
  if (read === "not_started") await tryExec(ctx, job.source_instance_id!, moveFitStartCommand(job.job_id, factsOf(job)), SHORT_EXEC_MS);
  return { kind: "wait", delayMs: FIT_POLL_MS };
}

/**
 * Waits for the chats' save (it stops what still runs and writes the saved
 * chat copy, so the chats read the same while it moves), which `make` started
 * beside the making. The copy starts only after it.
 */
async function save(job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const facts = factsOf(job);
  const goOn = (end: MoveFacts): StepResult => ({ kind: "next", step: "serve", patch: { facts_json: JSON.stringify(end), message: copyingMessage(job, params.to) } });
  if (facts.saveEndedAt != null) return goOn(facts);
  if (facts.saveStartedAt == null) {
    // Not started beside the making (its start failed, or the computer was asleep then): now, as before.
    if (!(await startSave(job, ctx))) return goOn(savedFacts(facts, ctx.now, false));
    return { kind: "wait", delayMs: SAVE_POLL_MS, patch: { facts_json: JSON.stringify({ ...facts, saveStartedAt: ctx.now }) } };
  }
  const { state, ended } = await readSave(job, ctx, facts);
  if (ended) return goOn(ended);
  // Past its time the move goes on, as a save past its exec time always did: the saved copy may be a few minutes old.
  if (ctx.now - facts.saveStartedAt > SAVE_WAIT_MAX_MS) return goOn(savedFacts(facts, ctx.now, false));
  // Its marker is gone (the old computer restarted since): started again, its wait still counted from the first start.
  if (state.kind === "not_started") await startSave(job, ctx);
  return { kind: "wait", delayMs: SAVE_POLL_MS };
}

async function serve(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const sourceId = job.source_instance_id!;
  let facts = factsOf(job);
  if (!facts.scouts) {
    // One the person moved onto it since the start would stay behind, on a computer this move deletes. An account that
    // doesn't answer is asked again (the step's next try), never read as "none".
    const since = await scoutsHomedOn(env, job.user_id, { instanceId: sourceId, machineKey: job.source_machine_key });
    if (since?.length) return { kind: "fail", refused: true, error: `a ${BRAND.BOT_NOUN} moved onto it meanwhile. Try again to take it along.` };
  }
  if (!facts.projects) {
    // Read while its ADE still runs; the pause below stops it.
    const listed = await tryExec(ctx, sourceId, PROJECTS_LIST_COMMAND, EXEC_MS);
    // Without the list the new computer does not know the projects, and never takes their settings over.
    if (!listed || listed.exitCode !== 0) throw new Error("DAEX couldn't read the old computer's projects.");
    facts = { ...facts, projects: readProjectRoots(listed.stdout) };
  }
  // Noted before the pause: whatever happens next, an undo lets its ADE start again.
  facts = { ...facts, pausedAt: facts.pausedAt ?? ctx.now, counted: true };
  await ctx.save({ facts_json: JSON.stringify(facts) });
  const paused = await ctx.provider.exec(sourceId, pauseAndServeHomeCommand(MOVE_SERVE_PORT, facts), EXEC_MS);
  if (facts.scouts && /^brain_running$/m.test(paused.stdout)) return { kind: "fail", error: "its DAEX didn't stop, so its files can't be copied safely." };
  if (!/started/.test(paused.stdout)) return { kind: "fail", error: "the old computer didn't start handing its files over." };
  return { kind: "next", step: "receive", patch: { facts_json: JSON.stringify(facts), message: copyingMessage(job, params.to) } };
}

async function receive(job: JobRow, ctx: JobContext): Promise<StepResult> {
  // The link is made here and handed straight to the new computer: never kept, never logged.
  const signed = await ctx.provider.signedUrl(job.source_instance_id!, { port: MOVE_SERVE_PORT, ttlSeconds: SERVE_LINK_TTL_S });
  const facts = factsOf(job);
  const pull = { copyStartedAt: facts.copyStartedAt ?? ctx.now };
  await ctx.save({ facts_json: withFacts(job, pull) });
  const started = await ctx.provider.exec(job.target_instance_id!, `${cloudHoldCommand("move", MOVE_HOLD_MS)}\n${receiveHomeOnceCommand(moveArchiveUrl(signed.url), { scouts: facts.scouts })}`, EXEC_MS);
  if (!/started/.test(started.stdout)) return { kind: "fail", error: "the new computer didn't start copying the files." };
  return { kind: "next", step: "copy", delayMs: COPY_POLL_MS, patch: { facts_json: withFacts(job, pull) } };
}

async function copy(job: JobRow, ctx: JobContext): Promise<StepResult> {
  const facts = factsOf(job);
  const started = facts.copyStartedAt ?? job.step_started_at ?? ctx.now;
  const read = await tryExec(ctx, job.target_instance_id!, MOVE_COPY_STATE_COMMAND, SHORT_EXEC_MS);
  const state = read ? moveCopyStateOf(read.stdout) : { kind: "running" as const };
  // The pull never started (the answer to its start was lost before it ran): start it again.
  if (state.kind === "not_started") return { kind: "next", step: "receive" };
  if (state.kind === "running") {
    if (ctx.now - started > MOVE_TRANSFER_TIMEOUT_MS) return { kind: "fail", error: "copying the files took too long." };
    return { kind: "wait", delayMs: COPY_POLL_MS };
  }
  if (state.code !== 0) {
    const tail = (await tryExec(ctx, job.target_instance_id!, MOVE_LOG_TAIL_COMMAND, SHORT_EXEC_MS))?.stdout.trim() ?? "";
    return { kind: "fail", error: `copying the files failed (exit ${state.code})${tail ? `: ${tail.slice(-300)}` : "."}` };
  }
  // tar's own 0 doesn't say the old computer sent everything: nothing is deleted before both ends' counts agree.
  if (facts.counted) {
    const endedAt = facts.copyEndedAt ?? ctx.now;
    const [served, received] = await Promise.all([
      tryExec(ctx, job.source_instance_id!, MOVE_SERVED_COMMAND, SHORT_EXEC_MS),
      tryExec(ctx, job.target_instance_id!, MOVE_RECEIVED_COMMAND, SHORT_EXEC_MS),
    ]);
    const problem = moveCopyProblem(served?.stdout ?? "", received?.stdout ?? "");
    if (problem === "unread") {
      if (ctx.now - endedAt > VERIFY_WAIT_MAX_MS) return { kind: "fail", error: "DAEX couldn't check that every file was copied." };
      return { kind: "wait", delayMs: VERIFY_POLL_MS, patch: { facts_json: withFacts(job, { copyEndedAt: endedAt }) } };
    }
    if (problem === "cut") return { kind: "fail", code: "copy_incomplete", error: "not every file arrived." };
    // The person's own files (often a container's, written as root): theirs to open up or delete.
    if (problem) return { kind: "fail", code: "files_unreadable", refused: true, error: `DAEX can't read some files on it, so the move would lose them: ${problem.unreadable.slice(0, 3).join("; ")}. Make them readable or delete them, then try again.` };
  }
  const transferMs = Math.max(0, (facts.copyEndedAt ?? ctx.now) - started);
  logCloud("cloud.move_copied", { jobId: job.job_id, sourceId: job.source_instance_id, instanceId: job.target_instance_id, transferMs });
  return { kind: "next", step: "register", patch: { facts_json: withFacts(job, { transferMs }), state: "finishing", message: "Finishing the move…" } };
}

async function register(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<StepResult> {
  const facts = factsOf(job);
  const targetId = job.target_instance_id!;
  if (facts.scouts && !await landScouts(ctx, targetId)) {
    if (ctx.now - (job.step_started_at ?? ctx.now) > LAND_WAIT_MAX_MS) return { kind: "fail", error: "the new computer's DAEX didn't start again." };
    return { kind: "wait", delayMs: SCOUTS_POLL_MS };
  }
  let warnings = facts.warnings;
  if (facts.projects?.length) {
    const added = await tryExec(ctx, targetId, registerProjectsCommand(facts.projects), EXEC_MS);
    if (!added || /^failed /m.test(added.stdout)) warnings = [...(warnings ?? []), "projects"];
  }
  // The Scouts' messages wait until they live there, and its hold until then: nothing sleeps it in between.
  if (facts.scouts) return { kind: "next", step: "handoff", patch: { message: `Moving its ${BRAND.BOT_NOUN} over…`, facts_json: withFacts(job, { warnings }) } };
  await settleOnTarget(env, job, ctx);
  return { kind: "next", step: "delete_source", patch: { state: "finishing", facts_json: withFacts(job, { warnings }) } };
}

/** Everything is on the new computer. Best effort: fetch tools and release the move hold in parallel with handing over held messages. */
async function settleOnTarget(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<void> {
  const targetId = job.target_instance_id!;
  await Promise.all([
    tryExec(ctx, targetId, FETCH_USED_AGENT_TOOLS_COMMAND, SHORT_EXEC_MS),
    tryExec(ctx, targetId, cloudReleaseHoldCommand("move"), SHORT_EXEC_MS),
    handOverHeldMessages(env, job, ctx),
  ]);
}

/** The new computer's DAEX, held down while the files came in, runs again on them. False while it doesn't answer yet. `last`: nobody asks again, so it waits for no copy that hangs. */
async function landScouts(ctx: JobContext, targetId: string, last = false): Promise<boolean> {
  const read = await tryExec(ctx, targetId, `${cloudHoldCommand("move", MOVE_HOLD_MS)}\n${landScoutsCommand({ endPull: last })}`, EXEC_MS);
  return read != null && /^ready$/m.test(read.stdout);
}

/** Asks a computer to take over the Scouts of the move's other one, and reads how far it is. An exec that didn't answer reads as still running. */
async function adoptScouts(ctx: JobContext, onInstanceId: string, ask: ScoutAdoption): Promise<ScoutAdoptionAnswer> {
  const read = await tryExec(ctx, onInstanceId, adoptScoutsCommand(ask), EXEC_MS);
  return read ? scoutAdoptionOf(read.stdout) : { kind: "running" };
}

/** The Scout a computer was launched for, whose claim goes with a move; none for a CTO's computer from before Scouts, or one that only hosts some. */
const ownScoutOf = async (env: CloudEnv, computer: ComputerRow | null): Promise<string | null> =>
  (computer?.bot_id && await botLinkLaunched(env, computer.instance_id) ? computer.bot_id : null);

const sizeWordOf = (size: CloudSize | null): string | null => size && sizeKeyOf(size);

/** What the new computer takes over from the old one. */
const handoffAsk = async (env: CloudEnv, job: JobRow, holder: ComputerRow | null): Promise<ScoutAdoption> => ({
  jobId: job.job_id,
  fromInstanceId: job.source_instance_id!,
  fromMachineKey: job.source_machine_key,
  fromDeviceId: factsOf(job).sourceDeviceId,
  ownScoutId: await ownScoutOf(env, holder),
  sizeId: sizeWordOf(sizeOf(paramsOf(job))),
});

/**
 * The Scouts live on the new computer from here: it checks what arrived,
 * registers their wakes, and writes their homes (`ade cloud adopt-scouts`).
 * It changes no home unless all of that held, so a failure undoes a move whose
 * Scouts never left. Safe to run again: a Scout that lives there already is done.
 */
async function handoff(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const facts = factsOf(job);
  const late = ctx.now - (job.step_started_at ?? ctx.now) > HANDOFF_WAIT_MAX_MS;
  // Noted before the ask: an undo then takes the homes back even if the answer is lost.
  if (facts.handoffAt == null) await ctx.save({ facts_json: withFacts(job, { handoffAt: ctx.now }) });
  const noted = { facts_json: withFacts(job, { handoffAt: facts.handoffAt ?? ctx.now }) };
  const answer = await adoptScouts(ctx, job.target_instance_id!, await handoffAsk(env, job, await targetOf(env, job)));
  if (answer.kind !== "done") {
    const why = answer.kind === "failed" ? answer.error : null;
    if (late || (answer.kind === "failed" && !answer.retry)) {
      return { kind: "fail", code: "scout_handoff", error: why ?? `the new computer didn't take the ${BRAND.BOT_NOUN} over in time.` };
    }
    return { kind: "wait", delayMs: SCOUTS_POLL_MS, patch: noted };
  }
  // The account says it too: nothing is deleted while a live Scout's home names the old computer, or while nobody knows.
  const left = await scoutsHomedOn(env, job.user_id, { instanceId: job.source_instance_id!, machineKey: job.source_machine_key }).catch(() => "unread" as const);
  if (left === "unread" && late) {
    // The Scouts run on the new computer by its own word, so an undo could cut their work: both computers stay.
    await settleOnTarget(env, job, ctx);
    return await keepSource(env, job, ctx, params, `DAEX couldn't check that its ${BRAND.BOTS_NOUN} left the old computer, so it's still there. Once they answer you, delete it from its card.`);
  }
  if (left === "unread" || left?.length) {
    if (late) return { kind: "fail", code: "scout_handoff", error: `a ${BRAND.BOT_NOUN} still lives on it.` };
    return { kind: "wait", delayMs: SCOUTS_POLL_MS, patch: noted };
  }
  logCloud("cloud.move_scouts_handed_over", { jobId: job.job_id, instanceId: job.target_instance_id, count: answer.scouts.length, warnings: answer.warnings });
  await settleOnTarget(env, job, ctx);
  return { kind: "next", step: "delete_source", patch: { state: "finishing", message: "Finishing the move…", ...noted } };
}

/** The new computer takes no Scout over from here: a run that outlasted the move's wait could still write their homes. A computer that isn't running writes none. */
async function stopTakingScouts(job: JobRow, ctx: JobContext): Promise<boolean> {
  const targetId = job.target_instance_id!;
  try {
    const { status } = await ctx.provider.getInstance(targetId);
    if (status === "deleted" || status === "deleting" || isRestingStatus(status)) return true;
  } catch (error) {
    return error instanceof CloudProviderError && error.status === 404;
  }
  const read = await tryExec(ctx, targetId, stopTakingScoutsCommand(job.job_id), EXEC_MS);
  return read != null && !/^brain_running$/m.test(read.stdout);
}

/**
 * A move that failed once its new computer had been asked to take the Scouts
 * over: whichever it took go back to the old computer, which still holds all
 * of their files, before the new one is deleted. True once no live Scout's
 * home names the new computer, and none can any more; until then the undo asks
 * again.
 */
async function takeScoutsBack(env: CloudEnv, job: JobRow, ctx: JobContext, source: ComputerRow): Promise<boolean> {
  if (!await stopTakingScouts(job, ctx)) return false;
  const target = { instanceId: job.target_instance_id!, machineKey: job.target_machine_key };
  const there = async () => await scoutsHomedOn(env, job.user_id, target);
  const taken = await there();
  if (taken && taken.length === 0) return true;
  const answer = await adoptScouts(ctx, source.instance_id, {
    jobId: job.job_id, fromInstanceId: target.instanceId, fromMachineKey: target.machineKey, ownScoutId: await ownScoutOf(env, source),
    sizeId: sizeWordOf(cloudSizeFor(source.type, source.cpu, source.memory_gb)), back: true,
  });
  logCloud("cloud.move_scouts_taken_back", { jobId: job.job_id, sourceId: source.instance_id, answer: answer.kind });
  if (answer.kind !== "done") return false;
  return ((await there())?.length ?? 0) === 0;
}

/**
 * The computer is no longer the Scout's: of two that stay after a move, only
 * the one it lives on is found as its own (`liveBotComputer`), and a later
 * move of that one isn't refused for the other. Marked, not deleted: the
 * provider still names the Scout on it, which would link it again
 * (`botFactsStatement`) once the other one is gone.
 */
export const unlinkBotStatement = (env: CloudEnv, instanceId: string, now: number): D1PreparedStatement =>
  env.DB.prepare("update cloud_bot_computers set unlinked_at = ? where instance_id = ? and unlinked_at is null").bind(now, instanceId);

/** What clients changed during the move: its chats are the new computer's now. `stays`: the old computer goes on too. */
async function handOverEdits(env: CloudEnv, job: JobRow, stays = true): Promise<void> {
  if (!job.source_machine_key || !job.target_machine_key || job.source_machine_key === job.target_machine_key) return;
  await env.DB.batch(movePendingEditsStatements(env, { userId: job.user_id, fromMachineKey: job.source_machine_key, toMachineKey: job.target_machine_key, ...(stays ? { besideInstanceId: job.target_instance_id! } : {}) }));
}

/** The old computer is kept (its delete failed, or wasn't safe): its ADE starts again, and the move is done without it gone. */
async function keepSource(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams, why = "The old computer couldn't be deleted, so it's still there. Delete it from its card."): Promise<StepResult> {
  await handOverEdits(env, job);
  // First, so the old computer's ADE, starting again, finds none of the lane's messages left to send.
  await handOverHeldMessages(env, job, ctx);
  await tryExec(ctx, job.source_instance_id!, `${MOVE_UNPAUSE_COMMAND}\n${releaseSourceCommand()}`, SHORT_EXEC_MS);
  await chargeTarget(env, job, ctx.now);
  await env.DB.batch([...tookPlaceStatements(env, job, job.target_instance_id!, ctx.now), unlinkBotStatement(env, job.source_instance_id!, ctx.now), retireRunnerSourceLinkStatement(env, job)]);
  reportCloudFailure("cloud.move_source_left", { jobId: job.job_id, sourceId: job.source_instance_id });
  return {
    kind: "end",
    patch: {
      state: "done",
      source_deleted: 0,
      message: `Moved ${sourceNameOf(job)} to a ${kindLabel(params.to)}. ${why}`,
    },
  };
}

/**
 * A Scout the person moved onto the old computer once its DAEX was paused for
 * the copy (or, in a move that took Scouts, since the account was last asked)
 * never ran there, and all it has is its account copy. The new computer takes
 * it over from that, as from a computer that is gone. Null once no Scout lives
 * on the old computer; past the wait it stays, and says why.
 */
async function bringLateScouts(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult | null> {
  const source = { instanceId: job.source_instance_id!, machineKey: job.source_machine_key };
  const late = await scoutsHomedOn(env, job.user_id, source).catch(() => "unread" as const);
  if (late !== "unread" && !late?.length) return null;
  const target = await targetOf(env, job);
  const takes = target && namesFeature(target.ade_features, SCOUT_MOVE_FEATURE);
  if ((late !== "unread" && !takes) || ctx.now - (job.step_started_at ?? ctx.now) > HANDOFF_WAIT_MAX_MS) {
    await ctx.save({ facts_json: withFacts(job, { scoutsStayedAt: ctx.now }) });
    return await keepSource(env, job, ctx, params, late === "unread"
      ? `DAEX couldn't check that no ${BRAND.BOT_NOUN} lives on the old computer, so it's still there. If none does, delete it from its card.`
      : `A ${BRAND.BOT_NOUN} moved onto the old computer meanwhile, so it's still there. Move that ${BRAND.BOT_NOUN}, then delete the old computer from its card.`);
  }
  if (late !== "unread") {
    const fromDeviceId = await computerDeviceId(env, job.user_id, source.machineKey);
    const answer = await adoptScouts(ctx, target!.instance_id, { ...await handoffAsk(env, job, null), fromDeviceId, sourceGone: true });
    logCloud("cloud.move_late_scouts", { jobId: job.job_id, instanceId: target!.instance_id, count: late!.length, answer: answer.kind });
  }
  return { kind: "wait", delayMs: SCOUTS_POLL_MS };
}

async function deleteSource(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const source = await sourceOf(env, job);
  if (!source) {
    await chargeTarget(env, job, ctx.now);
    return { kind: "next", step: "confirm_delete", patch: { source_deleted: 1 } };
  }
  const facts = factsOf(job);
  // Before each try: one can come between two of them.
  const waits = await bringLateScouts(env, job, ctx, params);
  if (waits) return waits;
  try {
    const gone = await deleteThroughGate(env, ctx.provider, source, { who: "move", reason: "moved" }, { ask: { at: ctx.now, ownJob: job.job_id, replaced: true, save: "none" } });
    if (!gone.ok) throw new CloudProviderError(gone.reason, gone.code, 409);
  } catch (error) {
    const tries = (facts.deleteTries ?? 0) + 1;
    logCloud("cloud.move_source_delete_failed", { jobId: job.job_id, tries, code: error instanceof CloudProviderError ? error.code : "unknown" });
    if (tries >= DELETE_TRIES) return await keepSource(env, job, ctx, params);
    return { kind: "wait", delayMs: DELETE_RETRY_MS, patch: { facts_json: withFacts(job, { deleteTries: tries }) } };
  }
  // Its backups go with its machine key; the lane's stay (the new computer holds the lane now).
  await deleteBackupsWithComputer(env, source, { replaced: true }).catch((error: unknown) =>
    reportCloudFailure("cloud.move_backups_left", { jobId: job.job_id, message: error instanceof Error ? error.message : "unknown" }));
  await chargeTarget(env, job, ctx.now);
  return { kind: "next", step: "confirm_delete", patch: { source_deleted: 1 } };
}

async function confirmDelete(job: JobRow, ctx: JobContext): Promise<StepResult> {
  const next: StepResult = { kind: "next", step: "rename" };
  try {
    const instance = await ctx.provider.getInstance(job.source_instance_id!);
    if (instance.status === "deleted" || instance.status === "deleting") return next;
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) return next;
    throw error;
  }
  const started = job.step_started_at ?? ctx.now;
  if (ctx.now - started > DELETE_CONFIRM_MAX_MS) {
    // The provider took the delete; its row here is closed. Logged for the owner, never a failed move.
    reportCloudFailure("cloud.move_source_delete_unconfirmed", { jobId: job.job_id, sourceId: job.source_instance_id });
    return next;
  }
  // Only the gate asks for a delete: a computer whose row closed because the provider had lost it may hold work.
  return { kind: "wait", delayMs: DELETE_CONFIRM_POLL_MS };
}

async function rename(env: CloudEnv, job: JobRow, ctx: JobContext, params: MoveParams): Promise<StepResult> {
  const name = sourceNameOf(job);
  const targetId = job.target_instance_id!;
  let renamed = true;
  // Hand over any messages held during `register` concurrently with renaming on the provider.
  await Promise.all([
    handOverHeldMessages(env, job, ctx),
    ctx.provider.setInstanceName(targetId, name).catch((error: unknown) => {
      renamed = false;
      logCloud("cloud.move_rename_failed", { jobId: job.job_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }),
  ]);
  const updates: D1PreparedStatement[] = [...tookPlaceStatements(env, job, targetId, ctx.now), retireRunnerSourceLinkStatement(env, job)];
  if (renamed) {
    updates.push(env.DB.prepare("update cloud_computers set name = ? where instance_id = ?").bind(name, targetId));
  }
  if (job.target_machine_key) {
    updates.push(env.DB.prepare("update machines set custom_name = ? where user_id = ? and machine_key = ?").bind(name, job.user_id, job.target_machine_key));
  }
  await env.DB.batch(updates);
  const facts = factsOf(job);
  logCloud("cloud.machine_moved", { jobId: job.job_id, sourceId: job.source_instance_id, instanceId: targetId, to: params.to, transferMs: facts.transferMs ?? null, warnings: facts.warnings ?? [], renamed });
  const notes = [
    facts.warnings?.includes("projects") ? " Some projects didn't open there; add them again in DAEX." : "",
    renamed ? "" : ` It's named ${facts.targetName ?? "the new computer"} for now.`,
    params.to === "standard" ? ` ${MOVE_LEAVES_SENTENCE.replace("aren't", "weren't")}` : "",
  ].join("");
  return { kind: "end", patch: { state: "done", message: `Moved ${name} to a ${kindLabel(params.to)}.${notes}` } };
}

async function runMoveStep(env: CloudEnv, row: JobRow, ctx: JobContext): Promise<StepResult> {
  const job: JobRow = { ...row, step: moveStepOf(row.step) };
  const result = await runStepOf(env, job, ctx);
  if (result.kind !== "next") return result;
  const facts = factsOf({ ...job, ...(result.patch?.facts_json !== undefined ? { facts_json: result.patch.facts_json } : {}) });
  return facts.scouts ? { ...result, step: scoutStepName(result.step) } : result;
}

async function runStepOf(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<StepResult> {
  const params = paramsOf(job);
  if (TARGET_FREE_STEPS.has(job.step) || TARGET_STEPS.has(job.step)) {
    const target = await targetOf(env, job);
    if (!target && TARGET_STEPS.has(job.step)) return TARGET_GONE;
    if (TARGET_FREE_STEPS.has(job.step)) await keepTargetFree(env, job, target, ctx.now);
  }
  switch (job.step) {
    case MOVE_WAIT_STEP: return await waitIdle(env, job, ctx, params);
    case "make": return await make(env, job, ctx, params);
    case "join": return await join(env, job, ctx, params);
    case "wake": return await wake(env, job, ctx, params);
    case "fit": return await fit(job, ctx, params);
    case "save": return await save(job, ctx, params);
    case "serve": return await serve(env, job, ctx, params);
    case "receive": return await receive(job, ctx);
    case "copy": return await copy(job, ctx);
    case "register": return await register(env, job, ctx);
    case "handoff": return await handoff(env, job, ctx, params);
    case "delete_source": return await deleteSource(env, job, ctx, params);
    case "confirm_delete": return await confirmDelete(job, ctx);
    case "rename": return await rename(env, job, ctx, params);
    default: return { kind: "fail", error: "DAEX Cloud lost track of this move." };
  }
}

/** The sentence's end once the undo ran: what is left as it was. */
function asWasSentence(job: JobRow): string {
  const name = sourceNameOf(job);
  return job.target_instance_id ? `${name} is as it was, and the new computer was deleted.` : `${name} is as it was.`;
}

const STARTS_WITH_PRODUCT_NAME = new RegExp(String.raw`^${PRODUCT_NAME_PATTERN}\b`);

/**
 * Whether the old computer is really gone: off the account, or at the provider with its row still open.
 * Throws when the provider doesn't say: the undo asks again, and deletes nothing until it knows.
 */
async function sourceGone(ctx: JobContext, source: ComputerRow | null): Promise<boolean> {
  if (!source) return true;
  try {
    const { status } = await ctx.provider.getInstance(source.instance_id);
    return status === "deleted" || status === "deleting";
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) return true;
    throw error;
  }
}

/** The failure's end when the old computer isn't as it was: it was deleted beside the move. */
async function saySourceGone(job: JobRow, ctx: JobContext, left: string, patch: Parameters<JobContext["save"]>[0] = {}): Promise<void> {
  const gone = `${sourceNameOf(job)} was deleted meanwhile${left}`;
  if (job.state === "cancelled") return await ctx.save({ ...patch, message: `The move was cancelled. ${gone}` });
  const sentence = (job.error ?? "").replace(asWasSentence(job), gone);
  if (sentence || Object.keys(patch).length) await ctx.save({ ...patch, ...(sentence ? { message: sentence, error: sentence } : {}) });
}

/**
 * A move that failed once its copy had begun, and whose old computer is gone
 * since (deleted beside it): the new one holds what was copied, maybe the
 * only copy, so it stays, with the lane's messages, as a computer like any
 * other. The old one's Scouts live there from now on. False while they aren't
 * over yet: the undo asks again. After its `last` ask the computer stays all
 * the same: the ask is on its disk, and its DAEX goes on with it by itself.
 */
async function keepTarget(env: CloudEnv, job: JobRow, ctx: JobContext, target: ComputerRow, last = false): Promise<boolean> {
  const { projects = [], scouts } = factsOf(job);
  const register = projects.length ? [registerProjectsCommand(projects)] : [];
  if (scouts) {
    // Their homes still name the computer that is gone. What arrived whole is used; the rest comes from each Scout's account copy.
    const ask = { ...await handoffAsk(env, job, target), sourceGone: true };
    const landed = await landScouts(ctx, target.instance_id, last);
    let answer = "waiting";
    if (landed || last) {
      // Noted before the ask, as in `handoff`: were the old computer there again after all, the undo has Scouts to take back.
      await ctx.save({ facts_json: withFacts(job, { handoffAt: factsOf(job).handoffAt ?? ctx.now }) });
      // The projects first: a handoff takes their automations and wakes along, and DAEX there may start on the ask as soon as it is left.
      await tryExec(ctx, target.instance_id, [...register, leaveScoutsToTakeCommand(ask)].join("\n"), EXEC_MS);
      if (landed) answer = (await adoptScouts(ctx, target.instance_id, ask)).kind;
    }
    if (answer !== "done") {
      logCloud("cloud.move_kept_scouts_wait", { jobId: job.job_id, instanceId: target.instance_id, answer, last });
      if (!last) return false;
    }
  }
  // The projects first: what waits for the chats goes to their projects.
  if (!scouts && register.length) await tryExec(ctx, target.instance_id, register.join("\n"), EXEC_MS);
  // Now, not once the old one's row closes: nothing tells a computer that is on of a change that comes later.
  await handOverEdits(env, job, false);
  await handOverHeldMessages(env, job, ctx);
  await tryExec(ctx, target.instance_id, cloudReleaseHoldCommand("move"), SHORT_EXEC_MS);
  await chargeTarget(env, job, ctx.now);
  await env.DB.batch([...tookPlaceStatements(env, job, target.instance_id, ctx.now), retireRunnerSourceLinkStatement(env, job)]);
  // `source_deleted`: the lane's messages go to the new computer from now on (`moveMessageRouteOf`).
  await saySourceGone(job, ctx, ", so DAEX kept the new computer with the files that arrived.", { source_deleted: 1 });
  reportCloudFailure("cloud.move_target_kept", { jobId: job.job_id, sourceId: job.source_instance_id, instanceId: target.instance_id });
  return true;
}

/**
 * Undoes a move that stopped before its old computer was deleted: lets the
 * old computer's ADE start again, ends the new computer's launch, deletes the
 * new computer (its account machine row goes with it). A delete the provider
 * refuses is owed (`owedDeletes.ts`): the computer is stopped and charges
 * nothing, and the launch sweep tries it every tick until it goes. The new
 * computer stays when the old one is gone and files may have arrived (`keepTarget`).
 */
async function undoMove(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<boolean> {
  if (job.source_deleted === 1) {
    await retireRunnerSourceLinkStatement(env, job).run();
    return true;
  }
  const facts = factsOf(job);
  const source = await sourceOf(env, job);
  if (source && (facts.pausedAt != null || facts.sourceHeld || facts.sourceMarked)) {
    // Before anything that may have to wait and ask again: the old computer's DAEX never waits with it.
    // The entrypoint clears a pause two hours old by itself, so one this misses comes back on its own.
    // Held or marked but never paused (the save beside the making held it): only the hold and the mark go.
    // A mark this misses (the computer was asleep) expires as the hold does; meanwhile a refused send goes
    // to the queue, which no longer holds it, and the computer sends it from there.
    const unpause = `${facts.handoffAt != null ? `${SCOUTS_ARRIVING_COMMAND}\n` : ""}${facts.pausedAt != null ? `${MOVE_UNPAUSE_COMMAND}\n` : ""}`;
    await tryExecIfRunning(ctx, source.instance_id, `${unpause}${releaseSourceCommand()}`, SHORT_EXEC_MS, "cloud.move_exec_failed", source.status);
  }
  // A delete of the old computer is on its way: only its end says whether the new one holds the only copy.
  if ((source?.idle_deleting_at ?? 0) >= deleteClaimCutoff(ctx.now)) return false;
  // Before the copy the account's row says it: nothing on the new computer could be lost.
  const copied = facts.copyStartedAt != null;
  if (copied ? await sourceGone(ctx, source) : !source) {
    const target = await targetOf(env, job);
    // What arrived can't be told for sure, so the new computer stays, with whatever it got.
    if (copied && target) return await keepTarget(env, job, ctx, target);
    await saySourceGone(job, ctx, job.target_instance_id ? " and no files had been sent, so DAEX deleted the new computer too." : ".");
  }
  // Before the new computer goes: a Scout whose home names it would lose its way, and the old one still holds all of its files.
  if (facts.handoffAt != null && source) {
    if (!await takeScoutsBack(env, job, ctx, source)) return false;
    // Before the old computer is asked to send what the undo held (`undoHolds`).
    await ctx.save({ facts_json: withFacts(job, { scoutsOn: "source" }) });
  }
  let targetId = job.target_instance_id;
  if (job.target_launch_id) {
    // Closed first: a create still in flight for it deletes what it made, and its computer's reports are refused.
    const launch = await env.DB.prepare(`
      update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ?
      where launch_id = ? and state not in ('done', 'cancelled', 'failed') returning instance_id
    `).bind(ctx.now, job.target_launch_id).first<{ instance_id: string | null }>();
    targetId = targetId ?? launch?.instance_id ?? (await readLaunch(env, job.target_launch_id))?.instance_id ?? null;
  }
  // The lane stays on the old computer: what the new one was given comes back, and the old one sends what the move held.
  if (targetId && job.source_instance_id) {
    await env.DB.batch(handOverQueuedMessagesStatements(env, { userId: job.user_id, fromInstanceId: targetId, toInstanceId: job.source_instance_id, now: ctx.now }));
  }
  await sendHeldOnSource(env, job, ctx);
  if (!targetId) {
    await retireRunnerTargetLinkStatement(env, job).run();
    return true;
  }
  const target = await ownedComputer(env, job.user_id, targetId);
  if (!target) {
    await retireRunnerTargetLinkStatement(env, job).run();
    return true;
  }
  if (target.mac_delete_after_save_at == null) {
    const gone = await deleteThroughGate(env, ctx.provider, target, { who: "move", reason: MOVE_UNDONE_DELETE_REASON }, { ask: { at: ctx.now, ownJob: job.job_id, save: "none" }, owe: true });
    if (!gone.ok) {
      logCloud("cloud.move_target_delete_refused", { jobId: job.job_id, instanceId: target.instance_id, code: gone.code });
      return false;
    }
    // The old computer is free again: its next move or resize doesn't wait for a delete that is owed.
    if (gone.state === "owed") await moveEndedStatement(env, target.instance_id).run();
  }
  // Also when the delete is owed: until it goes, the Scout's computer is the old one alone. Not before it: a try that
  // ends halfway leaves a computer that the next one may keep (`keepTarget`).
  await env.DB.batch([unlinkBotStatement(env, target.instance_id, ctx.now), retireRunnerTargetLinkStatement(env, job)]);
  return true;
}

/**
 * The undo never got through (the provider didn't say whether the old computer
 * is there, for an hour): both computers stay, each a computer like any other.
 * The lane is the old one's, with the messages the move held.
 */
async function undoGaveUp(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<JobPatch> {
  const [source, target] = await Promise.all([sourceOf(env, job), targetOf(env, job)]);
  if (!target) {
    await retireRunnerTargetLinkStatement(env, job).run();
    return {};
  }
  // The files that arrived stay with the new computer, whether or not its DAEX took the Scouts over yet. The person is never told to delete the only copy.
  if (!source || await sourceGone(ctx, source).catch(() => false)) {
    await keepTarget(env, job, ctx, target, true);
    return {};
  }
  // Before the account is read: a run still going there, or an ask left on its disk (`keepTarget`), would take the Scouts
  // from the old computer afterwards, which works on.
  const asked = factsOf(job).handoffAt != null;
  const stopped = !asked || await stopTakingScouts(job, ctx);
  // A Scout that went over and couldn't be brought back lives on the new computer: its computer, its messages, and what its
  // chats borrowed (`tookPlaceStatement`) are that one's. Otherwise the new one took nobody's place. Null: the account
  // didn't say, or a run that couldn't be stopped may still take one. Then each keeps what it has, also as the Scout's
  // computer, and the person is told to look.
  const homed = asked ? await scoutsHomedOn(env, job.user_id, computerAddress(target, job.target_machine_key)).catch(() => null) : [];
  const over = stopped || homed?.length ? homed : null;
  const scoutsOver = Boolean(over?.length);
  await ctx.save({ facts_json: withFacts(job, { scoutsOn: scoutsOver ? "target" : "source" }) });
  // Its DAEX was held down for the copy (`receiveHomeOnceCommand`) or for the undo (`stopTakingScouts`): it stays, so it runs.
  await tryExec(ctx, target.instance_id, `${MOVE_UNPAUSE_COMMAND}\n${cloudReleaseHoldCommand("move")}`, SHORT_EXEC_MS);
  await chargeTarget(env, job, ctx.now);
  await env.DB.batch([
    ...(scoutsOver ? [...tookPlaceStatements(env, job, target.instance_id, ctx.now), retireRunnerSourceLinkStatement(env, job)] : [moveEndedStatement(env, target.instance_id), retireRunnerTargetLinkStatement(env, job)]),
    ...(over ? [unlinkBotStatement(env, scoutsOver ? source.instance_id : target.instance_id, ctx.now)] : []),
  ]);
  if (scoutsOver) {
    await handOverEdits(env, job);
    await handOverHeldMessages(env, job, ctx);
    const kept = `DAEX couldn't undo all of it, so both computers are still there, and its ${BRAND.BOT_NOUN} is on the new one.`;
    const said = (job.error ?? "").replace(asWasSentence(job), kept);
    return { message: said, error: said };
  }
  await env.DB.batch(handOverQueuedMessagesStatements(env, { userId: job.user_id, fromInstanceId: target.instance_id, toInstanceId: source.instance_id, now: ctx.now }));
  await sendHeldOnSource(env, job, ctx);
  const both = over
    ? `${sourceNameOf(job)} is as it was, but DAEX couldn't delete the new computer, so both are still there. Delete the new one from its card.`
    : `DAEX couldn't check which computer its ${BRAND.BOT_NOUN} is on, so both are still there. Look at where the ${BRAND.BOT_NOUN} lives before you delete the other one.`;
  const message = job.state === "cancelled" ? `The move was cancelled. ${both}` : (job.error ?? "").replace(asWasSentence(job), both);
  return { message, ...(job.state === "cancelled" ? {} : { error: message }) };
}

registerJobKind(MOVE_JOB_KIND, {
  run: runMoveStep,
  failed: (job, error) => {
    // A refusal's own sentence ("That size isn't…") reads on after the colon; ADE's name keeps its capital.
    const why = STARTS_WITH_PRODUCT_NAME.test(error) ? error : `${error.charAt(0).toLowerCase()}${error.slice(1)}`;
    const sentence = `DAEX couldn't move ${sourceNameOf(job)}: ${/[.!?…]$/.test(why) ? why : `${why}.`} ${asWasSentence(job)}`;
    return { state: "failed", message: sentence, error: sentence, approval_url: null };
  },
  undo: (env, job, ctx) => undoMove(env, job, ctx),
  undoGaveUp,
  cancellable: (step) => CANCELLABLE_STEPS.has(moveStepOf(step)),
  cancelled: (job) => ({ state: "cancelled", message: `The move was cancelled. ${sourceNameOf(job)} is as it was.`, approval_url: null }),
});

/* ---- The routes ---- */

/** What the move route needs from routes.ts (passed in, so neither module imports the other). */
export type MoveRouteDeps = CloudJobDeps & {
  now: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The plan's and the account's rules for a move of `source` to `size`: hours, disk, the owner's limits. */
  refusal: (source: ComputerRow, size: CloudSize) => Promise<Response | null>;
};

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value.trim().toLowerCase());

/**
 * An app's own move (`moveFromInstanceId`) copies the home folder without
 * DAEX's own data, which would drop a scout's chat and memory. Only the
 * server's move takes them along.
 */
export const botMoveRefusal = (): Response => fail(
  "bot_move_unsupported",
  `This ${BRAND.NAME} can't move a ${BRAND.BOT_NOUN}'s ${BRAND.CLOUD_NAME} computer between Standard and Full. Update ${BRAND.NAME}, then try again.`,
  409,
);

/** SQL and its binds: no launch of the Scout this computer is home to is on its way. Holds for a computer that is home to none. */
const noLiveBotLaunch = (source: ComputerRow, now: number): { sql: string; binds: unknown[] } =>
  (source.bot_id ? { sql: `not ${liveBotLaunchSql}`, binds: [source.user_id, source.bot_id, now] } : { sql: "1 = 1", binds: [] });

async function liveMoveOf(env: CloudEnv, sourceId: string): Promise<JobRow | null> {
  return await env.DB.prepare("select * from cloud_jobs where kind = ? and source_instance_id = ? and state not in ('done', 'failed', 'cancelled') limit 1")
    .bind(MOVE_JOB_KIND, sourceId).first<JobRow>();
}

/**
 * The size a move makes: the one asked for (of the new kind), else the same
 * CPU and memory, else the smallest with no less memory. To a full computer that
 * can be a legacy shape (2 CPU, 4 GB; 4 CPU, 32 GB): apps in use move to it, asked or not.
 */
function moveSizeOf(source: ComputerRow, to: CloudMoveKind, { shapeId, sizeId, resources }: Record<string, unknown>): CloudSize | string {
  const type = typeOf(to);
  if (shapeId != null) {
    const asked = askedSize({ shapeId });
    if (!asked) return "That size isn't one DAEX Cloud offers.";
    return asked.type === type ? asked : `That size isn't a ${kindLabel(to)}'s.`;
  }
  if (sizeId != null) {
    const asked = cloudSizeForTier(sizeId as CloudTierId);
    if (!asked) return "That size isn't one DAEX Cloud offers.";
    if (asked.type !== type) return `That size isn't a ${kindLabel(to)}'s.`;
    return asked;
  }
  if (resources != null) {
    const shape = typeof resources === "object" ? resources as { cpu?: unknown; memoryGb?: unknown } : {};
    return cloudSizeFor(type, shape.cpu, shape.memoryGb) ?? `That size isn't a ${kindLabel(to)}'s.`;
  }
  return cloudSizeFor(type, source.cpu, source.memory_gb) ?? smallestSizeWith(type, source.memory_gb) ?? "Pick a size for it.";
}

/** `POST /cloud/instances/:id/move`. */
export async function handleMoveStart(request: Request, env: CloudEnv, source: ComputerRow, deps: MoveRouteDeps): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (!isUuid(body.moveId)) return badRequest("A move needs a move id (a UUID).");
  const moveId = body.moveId.trim().toLowerCase();
  const { now } = deps;
  // The same move again answers what it is, before any rule: it is not a new move.
  const existing = await readJob(env, moveId);
  if (existing) {
    if (existing.user_id !== source.user_id || existing.kind !== MOVE_JOB_KIND || existing.source_instance_id !== source.instance_id) {
      return badRequest("That move id can't be used.");
    }
    return json(moveRecordOf(existing), 200);
  }
  if (body.origin != null && body.origin !== "person") {
    return fail("person_only", "Only you can move a computer to the other kind. Ask in DAEX.", 403);
  }
  const to = body.to === "full" || body.to === "standard" ? body.to : null;
  if (!to) return badRequest("Move it to a standard or a full computer.");
  const timing = body.timing == null ? "now" : body.timing === "now" || body.timing === "idle" ? body.timing : null;
  if (!timing) return badRequest("That timing isn't one DAEX knows.");
  if (body.save != null && typeof body.save !== "boolean") return badRequest(UNREADABLE_REQUEST_MESSAGE);
  await withBotLink(env, source);
  if (!(await machineLaunchMinVersion(env))) return fail(SERVER_MOVE_UNAVAILABLE, SERVER_MOVE_UNAVAILABLE_MESSAGE, 409);
  if ((source.type === "vm" ? "vm" : "default") === typeOf(to)) {
    return fail("already_that_kind", `It's already a ${kindLabel(to)}. Use Resize to change its size.`, 409);
  }
  const size = moveSizeOf(source, to, body);
  if (typeof size === "string") return badRequest(size);
  // One move of a computer at a time: a second ask answers the one already running.
  const running = await liveMoveOf(env, source.instance_id);
  if (running) return json(moveRecordOf(running), 200);
  const launching = await env.DB.prepare(`
    select 1 as busy from cloud_launches where instance_id = ? and state in (${LAUNCH_BUSY_STATES.map(() => "?").join(", ")}) and updated_at > ? limit 1
  `).bind(source.instance_id, ...LAUNCH_BUSY_STATES, now - LAUNCH_BUSY_WINDOW_MS).first();
  if (launching) return fail("computer_busy", "This computer is still being set up. Try again when its lane has started.", 409);
  // A start of its Scout's computer that is still on its way may hand this very computer over, or make another beside it.
  const { sql: noBotLaunch, binds: noBotLaunchBinds } = noLiveBotLaunch(source, now);
  if (!await env.DB.prepare(`select 1 as free where ${noBotLaunch}`).bind(...noBotLaunchBinds).first()) return fail("computer_busy", BOT_COMPUTER_BUSY_MESSAGE, 409);
  if (source.bot_id && !mayMoveScouts(source)) return fail("computer_needs_update", `This computer's ${SCOUTS_NEED_UPDATE.slice("its ".length)}`, 409);
  const refused = await deps.refusal(source, size);
  if (refused) return refused;
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't move a computer right now. Try again soon.", 503);

  const chatRequest = moveChatRequestOf(body);
  const params: MoveParams = {
    to,
    type: size.type === "vm" ? "vm" : "default",
    cpu: size.cpu,
    memoryGb: size.memoryGb,
    timing,
    save: body.save !== false,
    ...(chatRequest ? { request: chatRequest } : {}),
  };
  const firstStep = timing === "idle" ? MOVE_WAIT_STEP : "make";
  const message = timing === "idle" ? `Waiting for ${source.name ?? source.instance_id}'s agents to finish…` : `Making the new ${kindLabel(to)}…`;
  /** Another ask for this computer got in first (one live job per computer), or the same id did: its record. */
  const winnerRecord = async (): Promise<Response | null> => {
    const winner = await readJob(env, moveId) ?? await liveMoveOf(env, source.instance_id);
    return winner && winner.user_id === source.user_id ? json(moveRecordOf(winner), 200) : null;
  };
  try {
    // Held to the row as it is now, not as it was read: a resize, an update, a delete or another move (an app's too) that began since then goes first.
    const started = await env.DB.prepare(`
      insert into cloud_jobs (job_id, kind, user_id, source_instance_id, source_name, source_machine_key, target_launch_id, params_json, state, step, message,
        facts_json, next_at, created_at, updated_at, expires_at)
      select ?, ?, ?, ?, ?, ?, ?, ?, 'making', ?, ?, '{}', ?, ?, ?, ? where ${jobMayStartSql()}
        and ${noBotLaunch}
    `).bind(
      moveId, MOVE_JOB_KIND, source.user_id, source.instance_id, source.name ?? source.instance_id, source.machine_key, crypto.randomUUID(),
      JSON.stringify(params), firstStep, message, now, now, now, now + JOB_RECORD_TTL_MS, source.instance_id, deleteClaimCutoff(now), ...noBotLaunchBinds,
    ).run();
    if (started.meta.changes !== 1) {
      const winner = await winnerRecord();
      if (winner) return winner;
      const since = await ownedComputer(env, source.user_id, source.instance_id);
      return (since && await deps.refusal(since, size)) ?? fail("computer_busy", COMPUTER_RESIZING_MESSAGE, 409);
    }
  } catch (error) {
    const winner = await winnerRecord();
    if (winner) return winner;
    throw error;
  }
  logCloud("cloud.move_started", { userId: source.user_id, jobId: moveId, sourceId: source.instance_id, to, timing });
  // The first step right after the answer; the minute cron runs it otherwise (and every later one).
  if (deps.waitUntil) deps.waitUntil(runJob(env, moveId, deps, { fromRequest: true }).catch(() => undefined));
  return json(moveRecordOf((await readJob(env, moveId))!), 201);
}

/** `GET /cloud/moves`, `GET /cloud/moves/:id`, `DELETE /cloud/moves/:id`. Rows only, but a cancel. */
export async function routeMoves(request: Request, path: string, env: CloudEnv, userId: string, deps: Pick<MoveRouteDeps, "now" | "waitUntil" | "provider" | "createComputer">): Promise<Response> {
  const notFound = () => fail("not_found", "DAEX Cloud has no such move.", 404);
  if (path === "/cloud/moves") {
    if (request.method !== "GET") return notFound();
    const rows = (await env.DB.prepare(`
      select * from cloud_jobs where user_id = ? and kind = ? and (state not in ('done', 'failed', 'cancelled') or updated_at > ?)
      order by created_at desc limit ?
    `).bind(userId, MOVE_JOB_KIND, deps.now - LIST_FINISHED_MS, LIST_LIMIT).all<JobRow>()).results ?? [];
    return json({ moves: rows.map(moveRecordOf) } satisfies CloudMoveList);
  }
  const moveId = path.slice("/cloud/moves/".length);
  if (!isUuid(moveId)) return notFound();
  const job = await readJob(env, moveId.toLowerCase());
  if (!job || job.user_id !== userId || job.kind !== MOVE_JOB_KIND) return notFound();
  if (request.method === "GET") {
    nudgeJob(env, job, { provider: deps.provider, createComputer: deps.createComputer }, deps.waitUntil, deps.now);
    return json(moveRecordOf(job));
  }
  if (request.method !== "DELETE") return notFound();
  if (job.state === "cancelled") return json(moveRecordOf(job));
  if (job.state === "done" || job.state === "failed" || !CANCELLABLE_STEPS.has(moveStepOf(job.step))) {
    return fail("move_started", "The copy already started, so the move can't be cancelled now.", 409);
  }
  await requestJobCancel(env, job.job_id, deps.now);
  // The cancel is done by the runner at the step's end: right away when no step runs now.
  if (deps.provider) await runJob(env, job.job_id, { provider: deps.provider, createComputer: deps.createComputer }, { fromRequest: true });
  return json(moveRecordOf((await readJob(env, job.job_id))!));
}

/** The minute cron's share of moves (and every later job kind). */
export async function runCloudMoves(env: CloudEnv, deps: CloudJobDeps): Promise<number> {
  return await runCloudJobs(env, deps);
}
