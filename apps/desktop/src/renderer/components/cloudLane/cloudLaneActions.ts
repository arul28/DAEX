import type {
  CloudLaneArchiveAnswer,
  CloudLaneDeleteOptions,
  CloudLaneDeleteResult,
  CloudLaneFreeResult,
  CloudLaneJobSnapshot,
  CloudLaneLifeMethod,
  CloudLaneLifeResults,
  CloudLaneTierTiming,
  CloudLaneWithoutComputer,
  CloudLaneWorkState,
} from "../../../shared/cloudLaneLife";
import type { CloudDeletedLane } from "../../../../../account-directory/src/cloud/contract";
import type { CloudTierRequestAnswerArgs } from "../../../shared/cloudTierRequest";
import type { CloudSizeId } from "../../../shared/cloudTiers";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { rootAppStoreApi } from "../../state/appStore";
import { adeCloudLaneComputerForMachine, adeCloudLaneComputersNow, forgetCloudLaneComputer, noteCloudLaneMachines, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { resolveAdeCloudLaneBinding } from "../chat/adeCloudLaneBinding";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { connectMachine } from "../../lib/machineConnect";
import { navigateToAppTarget } from "../../lib/openExternal";
import { BRAND } from "../../../shared/brand";
import { captureError } from "../../../shared/sentry/capture";
import { cloudMachineAllows, type CloudComputerAction } from "../../../shared/cloudMac";

/**
 * What ADE does to a cloud lane's computer, from every place that shows one
 * (the dashboard, the Lanes tab and lane menus, the chat).
 *
 * Delete, keep the lane without its computer, the size change, its steps and
 * the lanes without a computer are account level: this app's main process
 * acts on the computer by its ADE Cloud id (`cloud.laneLife`), so they take
 * no pin and answer the same whichever machine a project tab is bound to.
 * Clear caches runs ON the lane's computer, so it resolves that computer's
 * binding and passes it as the pin.
 *
 * ADE Web answers each one through the account server with its own account
 * token (`webclient/adapter/cloudLaneLifeWeb.ts`), with no computer of the
 * person's. Each one is checked for: an older preload lacks them.
 */

export const CLOUD_LANE_LIFE_UNAVAILABLE = `Do this in the ${BRAND.NAME} desktop app. This window can't change ${BRAND.CLOUD_NAME} lanes.`;

function laneLife(): NonNullable<NonNullable<typeof window.ade.cloud>["laneLife"]> | null {
  // The web app's stand-in for a missing member is truthy: ask whether it is real.
  const run = typeof window !== "undefined" ? window.ade?.cloud?.laneLife : null;
  return isAdeAvailable(run) ? run : null;
}

async function call<M extends CloudLaneLifeMethod>(method: M, args?: unknown): Promise<CloudLaneLifeResults[M]> {
  const run = laneLife();
  if (!run) throw new Error(CLOUD_LANE_LIFE_UNAVAILABLE);
  return await run({ method, args });
}

export function cloudLaneLifeAvailable(): boolean {
  return laneLife() != null;
}

/**
 * Whether this window can change a cloud lane's computer: delete it, free it,
 * change its size in place. The desktop and ADE Web both can.
 */
export function cloudLaneChangesAvailable(): boolean {
  return cloudLaneLifeAvailable();
}

/**
 * Whether this window can move a lane's computer to the other kind (Standard
 * ↔ Full). ADE's server runs a move; every window that has `laneLife` offers it.
 */
export function cloudLaneMovesAvailable(): boolean {
  return cloudLaneLifeAvailable();
}

/**
 * Grow disk (a disk-only size change) for one lane's computer, one rule for
 * the chat header, Manage lane's Computer tab and Settings › DAEX Cloud: a
 * Linux computer the server lets grow (`disk_grow`; a Mac's drive can't),
 * with no change of it running, and none that failed, is being deleted or
 * is out of reach (`ready`). `machine` is the computer as a list read it
 * (what it refuses); null before that read.
 */
export function cloudLaneGrowDiskOffered(input: {
  machine: { unsupported?: readonly CloudComputerAction[] | null } | null;
  mac: boolean;
  ready: boolean;
  changing: boolean;
}): boolean {
  return cloudLaneChangesAvailable()
    && input.machine != null
    && !input.mac
    && input.ready
    && !input.changing
    && cloudMachineAllows(input.machine, "disk_grow");
}

/** Whether the computer holds work that isn't on GitHub (null: the check couldn't run). */
export async function cloudLaneWorkState(instanceId: string, options?: { wake?: boolean }): Promise<CloudLaneWorkState> {
  return await call("workState", { instanceId, ...(options?.wake === true ? { wake: true } : {}) });
}

export async function deleteCloudLane(instanceId: string, options: CloudLaneDeleteOptions & { skipCheck: boolean }): Promise<CloudLaneDeleteResult> {
  const done = await call("deleteLane", {
    instanceId,
    skipCheck: options.skipCheck,
    keepChats: options.keepChats === true,
    ...(options.onlyChats ? { onlyChats: [...options.onlyChats] } : {}),
    ...(options.keepLane ? { keepLane: true } : {}),
    ...(typeof options.onlyIfRestedAt === "number" ? { onlyIfRestedAt: options.onlyIfRestedAt } : {}),
    ...(typeof options.onlyBefore === "number" ? { onlyBefore: options.onlyBefore } : {}),
    ...(options.withoutCopy ? { withoutCopy: true } : {}),
  });
  if (done.ok) forgetCloudLaneComputer(instanceId);
  return done;
}

/**
 * Pushes the lane's work, removes its computer and keeps the lane: the next
 * message makes a fresh computer. A chat on it then reads "ADE Cloud"
 * with no computer, not the old computer's name.
 */
export async function freeCloudLane(instanceId: string): Promise<CloudLaneFreeResult> {
  const done = await call("freeLane", { instanceId });
  if (done.ok) forgetCloudLaneComputer(instanceId);
  return done;
}

export async function changeCloudLaneTier(input: {
  instanceId: string;
  sizeId: CloudSizeId;
  timing: CloudLaneTierTiming;
  /** A resize only: grow the disk to this many GB in the same step. */
  diskGb?: number | null;
  /** An agent's request card the person confirmed. */
  requestId?: string | null;
  requestedByChat?: string | null;
  /** That chat's runtime pin: whatever runs the change tells the chat's own machine how it ended. */
  requestedByChatPin?: OpenProjectBinding | null;
}): Promise<CloudLaneJobSnapshot> {
  return await call("changeTier", input);
}

/** The lane this computer was made for: from the lane index, read again when it doesn't know the computer yet. */
async function laneIdOnComputer(machineKey: string): Promise<string | null> {
  const known = adeCloudLaneComputerForMachine({ machineKey });
  if (known) return known.laneId;
  const result = await window.ade.cloud?.listMachines?.().catch(() => null);
  if (result?.state !== "ok" || result.computersUnread) return null;
  noteCloudLaneMachines(result.machines);
  return adeCloudLaneComputerForMachine({ machineKey })?.laneId ?? null;
}

/**
 * Opens the lane on the new computer a failed move kept (`keptTarget`): wakes
 * and connects it first. A move ADE Web follows names no lane, so the computer
 * says which. One that never came online, or has no lane, shows in Settings ›
 * DAEX Cloud, where it can be started. Throws the plain reason it can't connect.
 */
export async function openKeptMoveTarget(job: Pick<CloudLaneJobSnapshot, "laneId" | "keptTarget">): Promise<void> {
  const machineKey = job.keptTarget?.machineKey;
  const laneId = machineKey ? job.laneId ?? await laneIdOnComputer(machineKey) : null;
  if (!machineKey || !laneId) {
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-lanes" });
    return;
  }
  const address = await connectMachine(machineKey);
  navigateToAppTarget({ kind: "lane", laneId, machineId: address.kind === "remote" ? address.targetId : null });
}

export async function listCloudLaneJobs(): Promise<CloudLaneJobSnapshot[]> {
  if (!cloudLaneLifeAvailable()) return [];
  const jobs = await call("listJobs");
  return Array.isArray(jobs) ? jobs : [];
}

export async function retryCloudLaneJob(jobId: string): Promise<void> {
  await call("retryJob", { jobId });
}

/** Promotes a waiting ("when idle") tier-change job to run right now, stopping any running turn. */
export async function promoteCloudLaneJobNow(jobId: string): Promise<CloudLaneJobSnapshot | null> {
  return await call("promoteJobNow", { jobId });
}

export async function cancelCloudLaneJob(jobId: string): Promise<void> {
  await call("cancelJob", { jobId });
}

/** Closes a finished or failed job's card in every window. The computer stays as the job left it. */
export async function dismissCloudLaneJob(jobId: string): Promise<void> {
  await call("dismissJob", { jobId });
}

/** The lanes kept without a computer (a server read, no wake). Empty when this ADE can't ask. */
export async function listCloudLanesWithoutComputer(): Promise<CloudLaneWithoutComputer[]> {
  if (!cloudLaneLifeAvailable()) return [];
  const lanes = await call("lanesWithoutComputer");
  return Array.isArray(lanes) ? lanes : [];
}

/**
 * Whether the account keeps this lane without a computer (an ADE Cloud lane
 * that was freed or removed by the idle cleanup), read fresh: a lane freed a
 * moment ago is not in the last read. False when ADE can't tell.
 */
export async function isCloudLaneKeptWithoutComputer(laneId: string): Promise<boolean> {
  const lanes = await listCloudLanesWithoutComputer().catch(() => []);
  return lanes.some((lane) => lane.laneId === laneId);
}

/** Settings › ADE Cloud with a kept lane's row open (`CloudDashboard` reads `?lane=`). */
export function cloudKeptLaneSettingsPath(laneId: string): string {
  return `/settings?${new URLSearchParams({ tab: "ade-cloud", lane: laneId }).toString()}#cloud-lanes`;
}

export async function forgetCloudLaneWithoutComputer(laneId: string): Promise<void> {
  await call("forgetLaneWithoutComputer", { laneId });
}

/** Archives or unarchives a cloud lane whose computer is asleep or gone, on the server: nothing wakes. */
export async function setCloudLaneArchived(laneId: string, archived: boolean): Promise<CloudLaneArchiveAnswer> {
  return (await call("archiveLane", { laneId, archived })).answer;
}

/** The cloud lanes deleted in the last 30 days whose work is still saved (a server read). Empty where this window can't ask. */
export async function listDeletedCloudLanes(): Promise<CloudDeletedLane[]> {
  if (!cloudLaneLifeAvailable()) return [];
  return await call("deletedLanes") ?? [];
}

/** Whether a deleted cloud lane's work is kept for the 30-day undo: an older server keeps none, and one that can't be asked promises none. */
export async function cloudLaneUndoKept(): Promise<boolean> {
  return await call("deletedLanes").then((lanes) => lanes != null, () => false);
}

/** The lane is listed again, with no computer: its next message makes one, with the saved work. */
export async function restoreDeletedCloudLane(laneId: string): Promise<void> {
  await call("restoreDeletedLane", { laneId });
}

export async function removeDeletedCloudLane(laneId: string): Promise<void> {
  await call("removeDeletedLane", { laneId });
}

/**
 * Pushes every lane's work on the computer to GitHub (`cloud.pushAllWork`).
 * Account level, like the others. Throws with the computer's own sentence
 * when it couldn't.
 */
export async function pushCloudLaneWork(instanceId: string): Promise<string> {
  const push = window.ade?.cloud?.pushAllWork;
  if (!isAdeAvailable(push)) throw new Error(CLOUD_LANE_LIFE_UNAVAILABLE);
  const result = await push(instanceId);
  if (!result.ok) throw new Error(result.message || `${BRAND.NAME} couldn't push the work.`);
  return result.message || "Pushed all work to GitHub.";
}

/** The pin of a lane's DAEX Cloud computer, awake and connected: a person's click wakes one that sleeps. */
async function wakeAndPin(lane: AdeCloudLaneComputer): Promise<OpenProjectBinding> {
  const snapshot = await window.ade.remoteRuntime?.getConnectionSnapshot?.().catch(() => null);
  return await resolveAdeCloudLaneBinding({
    lane,
    originUrl: lane.projectOrigin,
    connections: snapshot?.connections ?? [],
    knownBindingFor: (targetId) => rootAppStoreApi.getState().crossMachineLanesByMachineId[targetId]?.binding ?? null,
    stillWanted: () => true,
    onWaking: () => {},
  });
}

/** Wakes and connects the computer of one DAEX Cloud lane, for a person's action that has to run there. */
export async function connectCloudLaneComputer(laneId: string): Promise<OpenProjectBinding> {
  const lane = adeCloudLaneComputersNow().find((computer) => computer.laneId === laneId);
  if (!lane) throw new Error(`${BRAND.NAME} couldn't find this lane's ${BRAND.CLOUD_NAME} computer. Try again in a moment.`);
  return await wakeAndPin(lane);
}

/**
 * Clears the lane computer's caches on that computer. The person's click
 * wakes it if it sleeps (the copy says so); ADE never does this on its own.
 */
export async function clearCloudLaneCaches(input: { instanceId: string | null; machine: CloudLaneMachine | null }): Promise<{ freedGb: number }> {
  const clear = window.ade?.cloud?.clearCaches;
  const { machine, instanceId } = input;
  if (!isAdeAvailable(clear) || !machine?.lane || !instanceId) throw new Error(CLOUD_LANE_LIFE_UNAVAILABLE);
  try {
    const pin = await wakeAndPin({
      instanceId,
      machineKey: machine.machineKey,
      state: machine.state,
      laneId: machine.lane.laneId,
      laneName: machine.lane.laneName,
      projectOrigin: machine.lane.projectOrigin,
    });
    return await clear(pin, instanceId);
  } catch (error) {
    // The person asked for it and sees the toast; Sentry gets every failure (the chat header and the dashboard both clear through here).
    captureError(error, {
      tags: { area: "ade-cloud", step: "clear_caches", state: machine.state },
      fingerprint: ["ade-cloud", "clear-caches"],
      level: "warning",
      handled: true,
    });
    throw error;
  }
}

/** Whether this window can send an answer to an agent's size request to the chat's machine. */
export function cloudTierRequestAnswersAvailable(): boolean {
  return isAdeAvailable(typeof window !== "undefined" ? window.ade?.cloud?.answerTierRequest : null);
}

/**
 * The person's answer to an agent's size request, sent to the CHAT's own
 * machine by the chat's runtime pin (never the tab's): the card is marked
 * answered there, and its agent is told. How the change ended goes there
 * from whatever runs it (`requestedByChatPin`), not from a window. Throws
 * when this window or that machine can't take it.
 */
export async function answerCloudTierRequest(pin: OpenProjectBinding, args: CloudTierRequestAnswerArgs): Promise<{ answered: boolean; toldAgent: boolean }> {
  const answer = window.ade?.cloud?.answerTierRequest;
  if (!isAdeAvailable(answer)) throw new Error("This window can't send your answer to the agent.");
  return await answer(pin, args);
}

/**
 * The ADE Cloud computer a lane lives on, when the lane is that computer's
 * own lane: the pin reaches a lane computer (its target carries the
 * computer's id as host name) and the computer's record names this lane.
 * Null for every other lane, which then deletes the usual way. `computers`
 * is the lane computer index a component reads (`useAdeCloudLaneComputers`).
 */
export function cloudLaneComputerOfLane(
  pin: OpenProjectBinding | null | undefined,
  laneId: string,
  computers: readonly AdeCloudLaneComputer[],
): { instanceId: string; laneName: string } | null {
  if (!pin || pin.kind !== "remote") return null;
  const computer = adeCloudLaneComputerForMachine({ hostname: pin.hostname ?? null, targetId: pin.targetId }, computers);
  if (!computer || computer.laneId !== laneId) return null;
  return { instanceId: computer.instanceId, laneName: computer.laneName };
}
