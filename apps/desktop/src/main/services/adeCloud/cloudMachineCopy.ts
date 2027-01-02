/**
 * Move for cloud machines (`moveCloudMachine`), used by lane size changes
 * (`cloudLaneLife.ts`) when moving between standard and full computers.
 *
 * The provider can't change a box's type directly, so moving a box to a VM
 * (or back) makes a new machine of the other type, streams the old one's home
 * folder into it (every repo, lane worktree with its uncommitted work, project
 * chat and provider sign-in, and the agents' own conversations from ADE's
 * provider homes so each chat resumes its agent's session; never ADE's own
 * identity or Docker's data), registers the projects there, gives it the old
 * name, and deletes the old box.
 *
 * Moving a lane between this Mac and a cloud machine is the cross-machine
 * handoff (`ade chat move`), which already carries a lane's commits and
 * uncommitted work to any machine on the account.
 *
 * ADE's server runs it when it can (`moveOnServer`), so it goes on with no app
 * open and needs no computer of the person's own; an older server, or one whose
 * computers can't run it yet, gets it run from here, where signing the new
 * machine in uses the approval window.
 */

import { randomUUID } from "node:crypto";
import {
  cloudInstanceType,
  cloudKindLabel,
  cloudShape,
  cloudShapeById,
  cloudShapeFor,
  isCloudMachineKind,
  type CloudCreateMachineResult,
  type CloudCreateProgress,
  type CloudMachineKind,
  type CloudShapeId,
} from "../../../shared/adeCloud";
import { cloudMadeByMetadata, normalizeCloudMachineName, type CloudAgentMaker } from "../../../shared/adeCloud";
import { CLOUD_LANE_METADATA_KEYS } from "../../../shared/cloudLaneLaunch";
import { CLOUD_MOVE_LOST_MESSAGE, cloudMoveStillUndoing } from "../../../shared/cloudLaneLife";
import { cloudSizeRequestOfShape } from "../../../shared/cloudTiers";
import { getErrorMessage } from "../shared/utils";
import { CloudProviderError, type CloudProvider, type CloudInstance, type CloudLogger } from "./cloudProvider";
import {
  CloudCreateCancelled,
  createCloudMachine,
  type CloudMachineCreatorDeps,
} from "./cloudMachineCreator";
import { CLOUD_FORMER_MACHINE_KEYS_METADATA, CLOUD_MACHINE_KEY_METADATA, formerMachineKeysAfterMove } from "./cloudMachines";
import { deleteCloudInstanceConfirmed } from "./cloudPendingCreates";
import { wakeThroughTransition } from "./cloudInstanceOps";
import { cloudHoldCommand, cloudReleaseHoldCommand } from "./cloudSleep";
import {
  MOVE_EXIT_COMMAND,
  MOVE_HOLD_MS,
  MOVE_LOG_TAIL_COMMAND,
  MOVE_SERVE_PORT,
  MOVE_TRANSFER_TIMEOUT_MS,
  MOVE_UNPAUSE_COMMAND,
  PROJECTS_LIST_COMMAND,
  moveArchiveUrl,
  pauseAndServeHomeCommand,
  readProjectRoots,
  receiveHomeCommand,
  registerProjectsCommand,
  FETCH_USED_AGENT_TOOLS_COMMAND,
} from "../../../../../account-directory/src/cloud/computerCommands";
import type { CloudMoveRecord } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";

export type CloudCopyDeps = CloudMachineCreatorDeps & {
  removeAccountMachine: (machineKey: string) => Promise<unknown>;
  /**
   * A move deleted its source: forget this desktop's saved connection to it,
   * as Delete computer does. Set only where those connections live (the
   * desktop's main process); a brain has none.
   */
  forgetMachineConnections?: (machine: { machineKey: string | null; instanceId: string }) => void;
};

const POLL_MS = 3_000;

/** The lane facts a computer carries (`CLOUD_LANE_METADATA_KEYS`), for the computer that replaces it. */
function laneMetadataOf(source: CloudInstance): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CLOUD_LANE_METADATA_KEYS) {
    const value = source.metadata[key];
    if (typeof value === "string" && value) out[key] = value;
  }
  return out;
}

/**
 * The abort reason of a follower that went away (the window that asked
 * closed): a move ADE's server runs goes on there, and only the following
 * here stops. Any other abort is the person's Cancel.
 */
export const CLOUD_STOP_FOLLOWING = "ade_cloud_stop_following";
const stoppedFollowing = (signal: AbortSignal | undefined): boolean => signal?.aborted === true && signal.reason === CLOUD_STOP_FOLLOWING;

export type CloudMoveResult = CloudCreateMachineResult & {
  movedFrom: string;
  /** The projects registered on the new machine. */
  projects: string[];
  transferMs: number;
  /** False when the old box couldn't be deleted (it is asleep and kept; delete it from its card). */
  sourceDeleted: boolean;
};

/**
 * A move that failed after its old computer was gone: ADE's server kept the
 * new one, with the files that arrived (`keepTarget` in `moves.ts` there).
 * The lane is on it now, and there is no move to try again.
 */
export class CloudMoveTargetKept extends Error {
  constructor(message: string, readonly target: { instanceId: string; machineKey: string | null }) {
    super(message);
    this.name = "CloudMoveTargetKept";
  }
}

/** A move on ADE's server that failed and was undone: the lane is on its old computer, as it was. */
export class CloudMoveUndone extends Error {}

/** ADE's server has no record of the move any more (it keeps one for a week), so it can't say how it ended. */
export class CloudMoveLost extends Error {}

export type CloudMoveArgs = {
  instanceId: string;
  machineKey?: string | null;
  to: CloudMachineKind;
  shape?: CloudShapeId | null;
  requestId?: string;
  madeByChat?: string | null;
  madeByAgent?: CloudAgentMaker | null;
  /** An unattended agent's yes (no person's tap): the server moves only for a person, so it runs here. */
  selfApprove?: boolean;
};

/** The parts of `CloudCopyDeps` a server move uses (no local create/delete fallback). */
export type CloudMoveServerDeps = Pick<CloudCopyDeps, "client" | "logger" | "sleep" | "forgetMachineConnections">;

export type CloudMoveOptions = {
  signal?: AbortSignal;
  /** The copy is done and the new machine is whole: called before the old one is deleted, so a caller can save it first. */
  onCopied?: (target: { instanceId: string; machineKey: string | null; name: string }) => void;
  /** False: the caller already stopped the turns and saved the chats, so the move doesn't again. */
  save?: boolean;
  /** Called once ADE's server took the move, with its id there: it goes on with no app open. */
  onServer?: (moveId: string) => void;
  /**
   * The move the caller already has on ADE's server, read there by its id
   * (its old computer may be gone). `again` is a Retry: one that ended with
   * the lane where it was is started anew. Without it (this app opened again)
   * the move is only followed, and never run from here.
   */
  serverMove?: { moveId: string; again: boolean };
  /** The move stopped, or was cancelled, and the server undoes it: it can't be cancelled (again), and only its end says where the lane is. */
  onUndoing?: (cancelled: boolean) => void;
  /**
   * A Retry's known move ended with the lane where it was (`lost`: the server
   * has no record of it any more), so a new one starts once this resolves. The
   * old computer worked on since the last save, so the new move saves again
   * whatever `save` says; the caller waits here for its agent when it must.
   */
  onStartAgain?: (lost: boolean) => Promise<void>;
  /**
   * The server's save of the old computer's chats, which runs while the new
   * computer is made (`saveState`): each change. An older server says nothing;
   * its save is done once the copy starts.
   */
  onSave?: (state: "running" | "done" | "warning") => void;
  /**
   * A move run from here (a server that can't run it): the caller's save of
   * the old computer's chats. It runs while the new computer is made, and the
   * copy waits for it. Unset: nothing is saved here.
   */
  saveHere?: () => Promise<void>;
};

/**
 * Moves a machine to the other type (box ↔ VM), keeping its work: a new
 * machine, the old one's home folder streamed into it, the old one deleted.
 * A failure before the copy landed deletes the new machine and leaves the old
 * one as it was.
 *
 * ADE's server runs it when it can (`moveOnServer`), so it goes on with this
 * app closed; an older server, or one whose computers can't run it yet, gets
 * the move run from here as before.
 */
export async function moveCloudMachine(
  deps: CloudCopyDeps,
  args: CloudMoveArgs,
  onProgress: (progress: CloudCreateProgress) => void,
  options: CloudMoveOptions = {},
): Promise<CloudMoveResult> {
  if (!isCloudMachineKind(args.to)) throw new Error("Move it to a standard or a full computer.");
  const requestId = args.requestId ?? randomUUID();
  const client = await deps.client();
  if (!args.selfApprove) {
    const served = await moveOnServer(deps, client, { ...args, requestId }, onProgress, options);
    if (served) return served;
    if (options.serverMove && !options.serverMove.again) throw new CloudMoveLost(CLOUD_MOVE_LOST_MESSAGE);
  }
  return await moveHere(deps, client, { ...args, requestId }, onProgress, options);
}

/**
 * Runs only ADE's server move (`POST /cloud/instances/:id/move`) and follows
 * it to its end. Null when this server can't run one (no move routes, or
 * `server_move_unavailable`); it never falls back to moving from here, so a
 * caller without the maker/window deps can use the existing move path when
 * the server offers it.
 */
export async function moveCloudMachineOnServer(
  deps: CloudMoveServerDeps,
  args: CloudMoveArgs,
  onProgress: (progress: CloudCreateProgress) => void,
  options: CloudMoveOptions = {},
): Promise<CloudMoveResult | null> {
  if (!isCloudMachineKind(args.to)) throw new Error("Move it to a standard or a full computer.");
  if (args.selfApprove) throw new Error("A server move only runs for the person.");
  const requestId = args.requestId ?? randomUUID();
  const client = await deps.client();
  return await moveOnServer(deps, client, { ...args, requestId }, onProgress, options);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** How often a server move is read while this app follows it. */
const SERVER_MOVE_POLL_MS = 3_000;
/** Reads that fail in a row before this app stops following (the move goes on there). */
const SERVER_MOVE_READ_FAILURES = 40;
const moveUnreadable = (error: unknown): Error =>
  new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to follow the move. It goes on there; check the computer's card. (${getErrorMessage(error)})`);

/**
 * The server's move (`POST /cloud/instances/:id/move`), followed to its end
 * with the same progress lines as a move run here. Null when this server
 * can't run one (an older one answers 404; `server_move_unavailable` until
 * its computers can), so the caller runs it here.
 */
async function moveOnServer(
  deps: CloudMoveServerDeps,
  client: CloudProvider,
  args: CloudMoveArgs & { requestId: string },
  onProgress: (progress: CloudCreateProgress) => void,
  options: CloudMoveOptions,
): Promise<CloudMoveResult | null> {
  if (!client.startMove || !client.readMove) return null;
  const logger: CloudLogger = deps.logger ?? {};
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const shape = args.shape ? cloudShape(args.shape) : null;
  const label = cloudKindLabel(args.to);
  /** Whether the caller's save still counts: not for a move that starts in the place of another. */
  let saved = options.save === false;
  const start = async (moveId: string): Promise<CloudMoveRecord | null> => {
    try {
      return await client.startMove!(args.instanceId, {
        moveId,
        to: args.to === "vm" ? "full" : "standard",
        // By its own id too: a server that reads `shapeId` takes exactly that size.
        ...(shape ? { ...cloudSizeRequestOfShape({ type: cloudInstanceType(args.to), cpu: shape.cpu, memoryGb: shape.memoryGb }), resources: { cpu: shape.cpu, memoryGb: shape.memoryGb } } : {}),
        // An agent's ask reaches here only after the person said yes on its card.
        origin: "person",
        timing: "now",
        ...(saved ? { save: false } : {}),
      });
    } catch (error) {
      if (error instanceof CloudProviderError && (error.status === 404 || error.code === "server_move_unavailable")) {
        logger.info?.("cloud.machine_move_here", { reason: error.code });
        return null;
      }
      throw error;
    }
  };
  /** The move the caller already has there, or null when the server has none by that id. */
  const readKnown = async (id: string): Promise<CloudMoveRecord | null> => {
    for (let failures = 1; ; failures += 1) {
      try {
        return await client.readMove!(id);
      } catch (error) {
        if (error instanceof CloudProviderError && error.status === 404) return null;
        if (failures >= SERVER_MOVE_READ_FAILURES || options.signal?.aborted) throw moveUnreadable(error);
      }
      await sleep(SERVER_MOVE_POLL_MS);
    }
  };
  const known = options.serverMove ? await readKnown(options.serverMove.moveId) : null;
  const again = options.serverMove?.again !== false;
  if (!known && !again) return null;
  const startAgain = async (lost: boolean): Promise<void> => {
    saved = false;
    await options.onStartAgain?.(lost);
  };
  if (options.serverMove && !known) await startAgain(true);
  // The move's id is the request's, so the same request again follows the same move.
  const first = known ?? await start(UUID.test(args.requestId) ? args.requestId : randomUUID());
  if (!first) return null;
  let record: CloudMoveRecord = first;
  // A Retry of a move that ended without moving: a new one. One still being undone, or that kept its new computer, is followed to its end below.
  const moved = record.sourceDeleted === true && record.targetInstanceId != null;
  if (again && !cloudMoveStillUndoing(record) && (record.state === "cancelled" || (record.state === "failed" && !moved))) {
    await startAgain(false);
    const next = await start(randomUUID());
    if (!next) return null;
    record = next;
  }
  const moveId = record.moveId;
  options.onServer?.(moveId);
  const progress = (stage: CloudCreateProgress["stage"], message: string, instanceId?: string | null, approvalUrl?: string | null) =>
    onProgress({ requestId: args.requestId, stage, message, ...(instanceId ? { instanceId } : {}), ...(approvalUrl ? { approvalUrl } : {}) });
  let copying = false;
  let copied = false;
  let lastLine = "";
  let lastSave: CloudMoveRecord["saveState"] = null;
  let failures = 0;
  const copiedTarget = (from: CloudMoveRecord) => ({
    instanceId: from.targetInstanceId!,
    machineKey: from.targetMachineKey ?? null,
    name: from.sourceName,
  });
  // Left behind, the old connection kept its chats pinned to a computer
  // that no longer exists, and every send there failed.
  const forgetSource = (from: CloudMoveRecord): void => {
    try {
      deps.forgetMachineConnections?.({ machineKey: args.machineKey ?? from.sourceMachineKey ?? null, instanceId: args.instanceId });
    } catch (error) {
      logger.warn?.("cloud.machine_move_connection_left", { error: getErrorMessage(error) });
    }
  };
  for (;;) {
    // Its window went away: only the following stops; the move goes on on ADE Cloud.
    if (stoppedFollowing(options.signal)) throw new Error(`${BRAND.NAME} stopped following the move here. It goes on on ${BRAND.CLOUD_NAME}; check ${record.sourceName}'s card.`);
    if (options.signal?.aborted && record.cancellable && client.cancelMove) {
      // The person's Cancel. Before the copy the server undoes it (now, or at its step's end); after, it goes on there to the end.
      const current = record;
      record = await client.cancelMove(moveId).catch((error: unknown): CloudMoveRecord => {
        logger.warn?.("cloud.machine_move_cancel_failed", { moveId, error: getErrorMessage(error) });
        return { ...current, cancellable: false };
      });
    }
    const line = record.message;
    if (record.saveState && record.saveState !== lastSave) options.onSave?.(record.saveState);
    lastSave = record.saveState ?? null;
    if (record.state === "making") {
      if (line !== lastLine) progress("creating", line);
    } else if (record.state === "joining") {
      if (line !== lastLine) progress("signing_in", line, record.targetInstanceId);
    } else if (record.state === "needs_approval") {
      if (line !== lastLine) progress("approve_elsewhere", line, record.targetInstanceId, record.approvalUrl);
    } else if (record.state === "copying") {
      // `copying` reads from the new computer's sign-in on; the copy itself
      // begins once the old one also saved (`copyStarted`; an older server
      // copies as soon as it says copying). Until then the line names the new
      // computer only, so a caller marks it made and waits on the save.
      const handing = record.copyStarted !== false;
      // The first copy line names the target, as a move run here does: a caller marks the new computer made.
      if (handing && !copying) progress("joining", `Copying ${record.sourceName}'s files to the new ${label}…`, record.targetInstanceId);
      else if (line !== lastLine) progress("joining", line, record.targetInstanceId);
      copying = handing;
    } else if ((record.state === "finishing" || record.state === "done") && !copied && record.targetInstanceId) {
      copied = true;
      options.onCopied?.(copiedTarget(record));
    }
    lastLine = line;
    if (record.state === "done") break;
    if (cloudMoveStillUndoing(record)) {
      options.onUndoing?.(record.state === "cancelled");
    } else if (record.state === "failed") {
      const message = record.error ?? record.message;
      if (record.sourceDeleted === true && record.targetInstanceId) {
        forgetSource(record);
        throw new CloudMoveTargetKept(message, { instanceId: record.targetInstanceId, machineKey: record.targetMachineKey ?? null });
      }
      throw new CloudMoveUndone(message);
    } else if (record.state === "cancelled") {
      throw new CloudCreateCancelled(record.message || "The move was cancelled.");
    }
    await sleep(SERVER_MOVE_POLL_MS);
    try {
      record = await client.readMove(moveId);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (error instanceof CloudProviderError && error.status === 404) throw new CloudMoveLost(CLOUD_MOVE_LOST_MESSAGE);
      if (failures >= SERVER_MOVE_READ_FAILURES) throw moveUnreadable(error);
    }
  }
  const sourceDeleted = record.sourceDeleted === true;
  if (sourceDeleted) forgetSource(record);
  const targetId = record.targetInstanceId!;
  // Kept, the old computer keeps its name; the new one has the name the move gave it.
  const name = sourceDeleted
    ? record.sourceName
    : await client.getInstance(targetId).then((instance) => instance.name ?? record.sourceName, () => record.sourceName);
  logger.info?.("cloud.machine_moved", { sourceId: args.instanceId, instanceId: targetId, to: args.to, sourceDeleted, onServer: true });
  return {
    instanceId: targetId,
    machineKey: record.targetMachineKey ?? null,
    name,
    joined: record.targetMachineKey != null,
    renamed: sourceDeleted,
    movedFrom: args.instanceId,
    projects: record.projects ?? [],
    transferMs: 0,
    sourceDeleted,
  };
}

/** The move run from this app, as before the server ran it. */
async function moveHere(
  deps: CloudCopyDeps,
  client: CloudProvider,
  args: CloudMoveArgs & { requestId: string },
  onProgress: (progress: CloudCreateProgress) => void,
  options: CloudMoveOptions,
): Promise<CloudMoveResult> {
  const { requestId } = args;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const logger: CloudLogger = deps.logger ?? {};
  const progress = (stage: CloudCreateProgress["stage"], message: string, instanceId?: string, approvalUrl?: string) =>
    onProgress({ requestId, stage, message, ...(instanceId ? { instanceId } : {}), ...(approvalUrl ? { approvalUrl } : {}) });
  const source = await client.getInstance(args.instanceId);
  const targetType = cloudInstanceType(args.to);
  if ((source.type ?? "default") === targetType) {
    throw new Error(`It's already a ${cloudKindLabel(args.to)}. Use Resize to change its size.`);
  }
  const sourceResources = source.resources ? { cpu: source.resources.cpu, memoryGb: source.resources.memory } : null;
  const shape = (args.shape ? cloudShape(args.shape) : null) ?? cloudShapeFor(sourceResources) ?? cloudShapeById("2x4");
  const sourceName = source.name ?? source.id;
  // The caller's save runs while the new machine is made; the copy waits for it.
  // Its failure is the move's, read at the copy; until then it is only held.
  const saving: Promise<unknown> = options.saveHere ? options.saveHere().then(() => null, (error: unknown) => error ?? new Error("The save failed.")) : Promise.resolve(null);
  let projectRoots: string[];
  let target: Awaited<ReturnType<typeof createCloudMachine>>;
  try {
    // The old box must be awake to hand its files over.
    if (source.status !== "running") {
      progress("creating", `Waking ${sourceName}…`);
      await wakeThroughTransition(client, source.id, undefined, { wakeReason: "manual_wake", clientSurface: "desktop" });
    }
    const listed = await client.exec(source.id, PROJECTS_LIST_COMMAND, { timeoutMs: 60_000 });
    projectRoots = readProjectRoots(listed.stdout);

    // 1. The new machine, signed in, named for now as the move's target.
    target = await createCloudMachine(deps, requestId, {
      kind: args.to,
      shape: shape.id,
      name: normalizeCloudMachineName(`${sourceName} (${cloudKindLabel(args.to)})`),
    }, onProgress, {
      signal: options.signal,
      moveFromInstanceId: source.id,
      metadata: {
        // The lane moves with its computer: pickers, the dashboard and a later
        // delete read the lane from here with no wake.
        ...laneMetadataOf(source),
        ade_moved_from: source.id,
        [CLOUD_FORMER_MACHINE_KEYS_METADATA]: formerMachineKeysAfterMove(source.metadata, args.machineKey ?? source.metadata[CLOUD_MACHINE_KEY_METADATA] ?? null),
        ...cloudMadeByMetadata(args),
      },
    });
  } catch (error) {
    // A failed wake, list or make leaves no new machine (its create cleans
    // up); the save beside it is waited for, not undone.
    await saving;
    throw error;
  }

  let transferMs = 0;
  try {
    // The copy starts only after the save: a cancel or a failed save meanwhile
    // takes the new machine away below, and the old one stays as it was.
    if (options.saveHere) progress("joining", `Saving ${sourceName}'s chats…`, target.instanceId);
    const saveError = await saving;
    if (saveError) throw saveError;
    if (options.signal?.aborted) throw new CloudCreateCancelled();
    // 2. Quiet the old machine's ADE so its databases are copied whole: the
    //    entrypoint holds the brain while `brain.paused` exists.
    progress("joining", `Copying ${sourceName}'s files to the new ${cloudKindLabel(args.to)}…`, target.instanceId);
    const paused = await client.exec(source.id, pauseAndServeHomeCommand(MOVE_SERVE_PORT), { timeoutMs: 60_000 });
    if (!/started/.test(paused.stdout)) throw new Error("The old machine didn't start handing its files over.");
    const signed = await client.signedUrl(source.id, { port: MOVE_SERVE_PORT, ttlSeconds: 3_600 });
    const started = Date.now();
    // The new machine's brain, idle during the copy, must not sleep it.
    await client.exec(target.instanceId, `${cloudHoldCommand("move", MOVE_HOLD_MS)}\n${receiveHomeCommand(moveArchiveUrl(signed.url))}`, { timeoutMs: 60_000 });
    let exit: number | null = null;
    while (exit == null) {
      if (Date.now() - started > MOVE_TRANSFER_TIMEOUT_MS) throw new Error("Copying the files took too long.");
      await sleep(POLL_MS);
      const read = await client.exec(target.instanceId, MOVE_EXIT_COMMAND, { timeoutMs: 30_000 }).catch(() => null);
      const raw = read?.stdout.trim();
      if (raw) exit = Number(raw);
    }
    if (exit !== 0) {
      const why = await client.exec(target.instanceId, MOVE_LOG_TAIL_COMMAND, { timeoutMs: 30_000 }).catch(() => null);
      throw new Error(`copying the files failed (exit ${exit})${why?.stdout.trim() ? `: ${why.stdout.trim().slice(-300)}` : "."}`);
    }
    transferMs = Date.now() - started;
    logger.info?.("cloud.machine_move_copied", { sourceId: source.id, instanceId: target.instanceId, transferMs });
    // 3. Its projects, registered with the new machine's ADE.
    if (projectRoots.length) await client.exec(target.instanceId, registerProjectsCommand(projectRoots), { timeoutMs: 120_000 });
    // Best effort: a failed start only means the first turn downloads its agent, as before.
    await client.exec(target.instanceId, FETCH_USED_AGENT_TOOLS_COMMAND, { timeoutMs: 30_000 })
      .catch((fetchError: unknown) => logger.warn?.("cloud.machine_move_tools_fetch_failed", { instanceId: target.instanceId, error: getErrorMessage(fetchError) }));
    // The move's work on the new machine is done: it may sleep when idle
    // again. The 45-minute time-out only covers an ADE that quit mid-move; a
    // failed move deletes the new machine, hold and all.
    await client.exec(target.instanceId, cloudReleaseHoldCommand("move"), { timeoutMs: 30_000 })
      .catch((release: unknown) => logger.warn?.("cloud.machine_move_release_failed", { instanceId: target.instanceId, error: getErrorMessage(release) }));
  } catch (error) {
    // The old machine is untouched but for the pause: let its ADE start again,
    // and take the half-made new one away.
    logger.warn?.("cloud.machine_move_failed", { sourceId: source.id, instanceId: target.instanceId, error: getErrorMessage(error) });
    await client.exec(source.id, MOVE_UNPAUSE_COMMAND, { timeoutMs: 30_000 })
      // The entrypoint clears a pause two hours old, so a box this misses comes back on its own.
      .catch((unpause: unknown) => logger.warn?.("cloud.machine_move_unpause_failed", { sourceId: source.id, error: getErrorMessage(unpause) }));
    await deleteCloudInstanceConfirmed(client, target.instanceId, { logger, sleep });
    if (target.machineKey) {
      await deps.removeAccountMachine(target.machineKey)
        .catch((removal: unknown) => logger.warn?.("cloud.machine_move_row_left", { error: getErrorMessage(removal) }));
    }
    // A cancel stays a cancel, so the caller reads it as one.
    if (error instanceof CloudCreateCancelled) throw error;
    throw new Error(`${BRAND.NAME} couldn't move ${sourceName}: ${getErrorMessage(error)} ${sourceName} is as it was, and the new machine was deleted.`);
  }

  options.onCopied?.({ instanceId: target.instanceId, machineKey: target.machineKey ?? null, name: target.name });

  // 4. The old box goes; the new one takes its name.
  let sourceDeleted = false;
  try {
    await client.deleteInstance(source.id, { reason: "moved" });
    sourceDeleted = await deleteCloudInstanceConfirmed(client, source.id, { logger, sleep });
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) sourceDeleted = true;
    else logger.warn?.("cloud.machine_move_source_left", { sourceId: source.id, error: getErrorMessage(error) });
  }
  if (!sourceDeleted) {
    // The old box stays: let its ADE start again.
    await client.exec(source.id, MOVE_UNPAUSE_COMMAND, { timeoutMs: 30_000 })
      .catch((error: unknown) => logger.warn?.("cloud.machine_move_unpause_failed", { sourceId: source.id, error: getErrorMessage(error) }));
  }
  const sourceKey = args.machineKey ?? source.metadata[CLOUD_MACHINE_KEY_METADATA] ?? null;
  if (sourceDeleted && sourceKey) {
    await deps.removeAccountMachine(sourceKey)
      .catch((removal: unknown) => logger.warn?.("cloud.machine_move_row_left", { error: getErrorMessage(removal) }));
  }
  if (sourceDeleted) {
    // Left behind, the old connection kept its chats pinned to a computer
    // that no longer exists, and every send there failed.
    try {
      deps.forgetMachineConnections?.({ machineKey: sourceKey, instanceId: source.id });
    } catch (error) {
      logger.warn?.("cloud.machine_move_connection_left", { error: getErrorMessage(error) });
    }
  }
  let renamed = target.renamed;
  if (target.machineKey && sourceDeleted) {
    renamed = await deps.renameMachine(target.machineKey, sourceName).then(() => true, () => false);
    await client.setInstanceName(target.instanceId, sourceName).catch((error: unknown) =>
      logger.warn?.("cloud.machine_move_rename_failed", { instanceId: target.instanceId, error: getErrorMessage(error) }));
  }
  logger.info?.("cloud.machine_moved", { sourceId: source.id, instanceId: target.instanceId, to: args.to, transferMs, sourceDeleted });
  return {
    ...target,
    name: renamed && sourceDeleted ? sourceName : target.name,
    renamed,
    movedFrom: source.id,
    projects: projectRoots,
    transferMs,
    sourceDeleted,
  };
}
