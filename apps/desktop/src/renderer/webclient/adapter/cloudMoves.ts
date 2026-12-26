import { cloudCatalogOf, type CloudCatalog } from "../../../shared/adeCloud";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import {
  CLOUD_LANE_CHANGE_RUNNING_MESSAGE,
  CLOUD_LANE_SAVE_WARNING_DETAIL,
  CLOUD_MOVE_LOST_MESSAGE,
  CLOUD_MOVE_UNDOING_DETAIL,
  cloudLaneJobSizeFields,
  cloudLaneJobStageIds,
  cloudMoveStillUndoing,
  type CloudLaneJobPhase,
  type CloudLaneJobSnapshot,
  type CloudLaneJobStage,
  type CloudLaneJobStageId,
} from "../../../shared/cloudLaneLife";
import { cloudTierRequestIdsOf } from "../../../shared/cloudTierRequest";
import { cloudResizeRefusal } from "../../../shared/cloudMac";
import { cloudAllSizes, cloudSizeIdOf, cloudSizeOfFields, cloudSizeRequest, cloudTier, cloudTierKindOf, cloudTierOfShape, type CloudTier } from "../../../shared/cloudTiers";
import type { CloudInstance, CloudMoveRecord } from "../../../../../account-directory/src/cloud/contract";
import { webTierRequestOf, type WebTierRequest, type WebTierRequestInput, type WebTierRequestTeller } from "./cloudLaneLifeWeb";
import { BRAND } from "../../../shared/brand";

/**
 * ADE Web's moves of a lane's computer to the other kind (Standard ↔ Full):
 * ADE's server runs them (`POST /cloud/instances/:id/move`, `moves.ts`), so
 * the web needs no computer of the person's. Each move reads as the desktop's
 * lane job (`CloudLaneJobSnapshot`), so the same cards show it. A size change
 * of the same kind goes to `resizeInPlace` (`cloudLaneLifeWeb.ts`).
 *
 * A move an agent's size request started tells that chat how it ended, from
 * this tab (`createWebTierRequestTeller`), as the tab's resizes do. The
 * request and the timing ride on the server's record, so any tab that
 * follows the move (a reload too) reads them.
 *
 * Followed by a read every few seconds while one runs and a view shows it
 * (or its asking chat waits to hear how it ends), and none otherwise.
 */

const POLL_MS = 4_000;

export type WebCloudResizeInPlace = (args: {
  computer: CloudInstance;
  tier: CloudTier;
  catalog: CloudCatalog;
  timing: "idle" | "now";
  diskGb?: unknown;
  /** An agent's size request the person confirmed: its chat is told how the change ended. */
  request?: WebTierRequestInput;
}) => CloudLaneJobSnapshot;

const iso = (ms: number) => new Date(ms).toISOString();
const isLive = (record: CloudMoveRecord) =>
  cloudMoveStillUndoing(record) || (record.state !== "done" && record.state !== "failed" && record.state !== "cancelled");

/** The size request a move answers, as the server keeps it on the move's record (none without one). */
const moveRequestFields = (request: WebTierRequest | null) =>
  (request ? { requestId: request.requestId, requestedByChat: request.chatSessionId, requestedByChatPin: request.pin } : {});

/** True while a server move is parked waiting for the agent on the old computer to finish its turn. */
function isWaitingForIdle(record: CloudMoveRecord): boolean {
  if (!isLive(record)) return false;
  if (record.step === "wait_idle") return true;
  return record.state === "making"
    && record.timing === "idle"
    && typeof record.message === "string"
    && /waiting for the agent to finish/i.test(record.message);
}

/**
 * The step a move is on, or stopped at, as the desktop's move steps name it.
 * Once it stops, `step` only says `undo` or `end`, so what it had reached says
 * where: the copy when that began or the new computer is all that is left, the
 * wait for the agent when nothing after it began, else the new computer. Never "Remove old computer": a move that got there
 * and stopped shows the copy that was undone, or kept.
 */
function activeStageOf(record: CloudMoveRecord): CloudLaneJobStageId {
  if (isWaitingForIdle(record)) return "save";
  switch (record.state) {
    case "failed":
    case "cancelled": {
      // The save begins with the new computer, so one that ran says the wait was over.
      const stillWaited = record.timing === "idle" && record.copyStarted === false && record.targetInstanceId == null && record.saveState == null;
      if (stillWaited || record.step === "wait_idle") return "save";
      // An older server doesn't say whether the copy began: it did soon after the new computer joined.
      const copied = record.copyStarted ?? record.targetMachineKey != null;
      return copied || record.sourceDeleted === true ? "copy" : "computer";
    }
    case "making":
    case "joining":
    case "needs_approval":
      return "computer";
    case "copying":
      return "copy";
    default:
      return "remove";
  }
}

function stagesOf(record: CloudMoveRecord): CloudLaneJobStage[] {
  const ids = cloudLaneJobStageIds("move");
  const at = new Date(record.updatedAt).toISOString();
  const finished = record.state === "done";
  const waitingIdle = isWaitingForIdle(record);
  const active = ids.indexOf(activeStageOf(record));
  const undoing = cloudMoveStillUndoing(record);
  // `copying` reads from the new computer's sign-in on; the copy itself waits for the save (`copyStarted`).
  const waitingOnSave = record.state === "copying" && record.copyStarted === false;
  return ids.map((id, index) => {
    // While waiting for the agent to finish, the `save` stage owns the wait so
    // the card shows "Waiting for the agent to finish" instead of "Make computer".
    if (id === "save") {
      if (waitingIdle) {
        return {
          id,
          status: "running",
          detail: record.message || "Waiting for the agent to finish",
          error: null,
          startedAt: iso(record.createdAt),
          endedAt: null,
        };
      }
      // The server saves the chats while it makes the new computer (`saveState`). An older server
      // says nothing of its save, which runs right before the copy: not a step this card follows.
      const status: CloudLaneJobStage["status"] = index !== active ? record.saveState ?? "skipped" : undoing ? "running" : record.state === "failed" ? "failed" : "skipped";
      return {
        id,
        status,
        detail: status === "running" && undoing ? CLOUD_MOVE_UNDOING_DETAIL : status === "warning" ? CLOUD_LANE_SAVE_WARNING_DETAIL : null,
        error: status === "failed" ? record.error ?? record.message : null,
        startedAt: status === "running" && undoing ? iso(record.createdAt) : null,
        endedAt: null,
      };
    }
    let status: CloudLaneJobStage["status"] = index < active ? "done" : index === active ? (waitingOnSave ? "pending" : "running") : "pending";
    if (finished) status = id === "remove" && record.sourceDeleted === false ? "warning" : "done";
    if (!finished && index === active && record.state === "failed" && !undoing) status = "failed";
    if (!finished && index === active && record.state === "cancelled" && !undoing) status = "skipped";
    return {
      id,
      status,
      detail: index === active && isLive(record) && !waitingOnSave ? (undoing ? CLOUD_MOVE_UNDOING_DETAIL : record.message) : id === "remove" && status === "warning" ? "The old computer is still there. Delete it from its card." : null,
      error: status === "failed" ? record.error ?? record.message : null,
      startedAt: status === "pending" ? null : index <= active ? iso(record.createdAt) : null,
      endedAt: status === "done" || status === "failed" || status === "warning" ? at : null,
    };
  });
}

function phaseOf(record: CloudMoveRecord): CloudLaneJobPhase {
  if (record.state === "done") return "online";
  if (record.state === "failed" && !isLive(record)) return "failed";
  if (record.state === "cancelled" && !isLive(record)) return "cancelled";
  if (isWaitingForIdle(record)) return "waiting";
  return "running";
}

/** The new computer of a move that failed after the old one was gone: the server kept it, with the lane's files. */
function moveKeptTarget(record: CloudMoveRecord): CloudLaneJobSnapshot["keptTarget"] {
  if (record.state !== "failed" || isLive(record) || record.sourceDeleted !== true || !record.targetInstanceId) return null;
  return { instanceId: record.targetInstanceId, machineKey: record.targetMachineKey ?? null };
}

/** A move as a lane job; its record names the timing and the size request it answers (an older server, neither: "now", none). */
export function laneJobOfMove(record: CloudMoveRecord): CloudLaneJobSnapshot {
  // An older server names no size for one outside the four tiers: its kind's smallest, so the card still says the kind.
  const to = cloudSizeOfFields(record) ?? (record.to === "full" ? "large" : "small");
  const kept = moveKeptTarget(record);
  const onTarget = record.targetInstanceId && (record.state === "done" || kept) ? record.targetInstanceId : null;
  const { requestId, requestedByChat } = cloudTierRequestIdsOf(record);
  return {
    jobId: record.moveId,
    kind: "move",
    timing: record.timing === "idle" ? "idle" : "now",
    instanceId: onTarget ?? record.sourceInstanceId,
    fromInstanceId: record.sourceInstanceId,
    machineKey: (record.state === "done" || kept ? record.targetMachineKey : record.sourceMachineKey) ?? null,
    laneId: null,
    laneName: record.sourceName,
    projectOrigin: null,
    ...cloudLaneJobSizeFields(null, to),
    ...(kept ? { keptTarget: kept } : {}),
    ...(cloudMoveStillUndoing(record) ? { undoing: true } : {}),
    phase: phaseOf(record),
    stages: stagesOf(record),
    error: phaseOf(record) === "failed" ? record.error ?? record.message : null,
    requestedByChat,
    requestId,
    startedAt: iso(record.createdAt),
    updatedAt: iso(record.updatedAt),
    endedAt: isLive(record) ? null : iso(record.updatedAt),
  };
}

/** A move the server no longer knows: ended, with nothing that says how. Without it a card would wait for ever. */
function lostMove(record: CloudMoveRecord): CloudMoveRecord {
  // Always newer than the record it ends, whichever clock is ahead: a view keeps the newest it was given.
  const updatedAt = Math.max(Date.now(), record.updatedAt + 1);
  return { ...record, state: "failed", step: undefined, message: CLOUD_MOVE_LOST_MESSAGE, error: CLOUD_MOVE_LOST_MESSAGE, updatedAt };
}

/** Whether a read says something new: two changes in one millisecond carry the same `updatedAt`. */
const moveChanged = (before: CloudMoveRecord, next: CloudMoveRecord): boolean =>
  (["updatedAt", "state", "step", "message", "sourceDeleted", "copyStarted", "saveState"] as const).some((field) => (before[field] ?? null) !== (next[field] ?? null));

export function createWebCloudMoves(api: () => CloudApiClient | null, options: {
  resizeInPlace: WebCloudResizeInPlace;
  /** A size change in place of this computer runs (this tab's): with the moves, one change of a computer at a time. */
  resizing: (instanceId: string) => boolean;
  /** A move that answers an agent's size request tells that chat how it ended, from this tab. */
  teller: WebTierRequestTeller;
}) {
  const listeners = new Set<(job: CloudLaneJobSnapshot) => void>();
  /** The moves this tab follows, with the last record of each. */
  const followed = new Map<string, CloudMoveRecord>();
  /** Cards the person closed: they leave every view of this tab. */
  const dismissed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** A move as this tab now knows it. Its asking chat hears how it ended, also when the person closed its card, or no tab was open then. */
  const follow = (record: CloudMoveRecord): CloudLaneJobSnapshot => {
    followed.set(record.moveId, record);
    const job = laneJobOfMove(record);
    options.teller.note(webTierRequestOf(record), job, record.sourceMachineKey ?? null);
    return job;
  };

  const publish = (record: CloudMoveRecord) => {
    const job = follow(record);
    if (dismissed.has(record.moveId)) return;
    for (const listener of listeners) listener(job);
  };

  /** Takes a move's card out of every view of this tab. */
  const closeCard = (record: CloudMoveRecord): CloudLaneJobSnapshot => {
    dismissed.add(record.moveId);
    const now = iso(Math.max(Date.now(), record.updatedAt + 1));
    const job = { ...laneJobOfMove(record), updatedAt: now, dismissedAt: now };
    for (const listener of listeners) listener(job);
    return job;
  };

  /** A view shows the moves, or a move's asking chat (its record names it) waits to hear how it ends. */
  const wanted = () => listeners.size > 0 || [...followed.values()].some((record) => isLive(record) && webTierRequestOf(record) != null);

  const schedule = () => {
    if (timer || !wanted() || ![...followed.values()].some(isLive)) return;
    timer = setTimeout(() => {
      timer = null;
      void poll();
    }, POLL_MS);
  };

  const poll = async () => {
    const client = api();
    if (!client) return;
    for (const record of [...followed.values()].filter(isLive)) {
      const next = await client.move(record.moveId).catch((error: unknown) => (error instanceof CloudApiError && error.status === 404 ? lostMove(record) : null));
      if (next && moveChanged(record, next)) publish(next);
    }
    schedule();
  };

  /** Computers a move or a Retry is being asked for, before the server's record of it exists: a second confirm is refused. */
  const reserving = new Set<string>();
  const moving = (instanceId: string): boolean =>
    reserving.has(instanceId) || [...followed.values()].some((record) => isLive(record) && record.sourceInstanceId === instanceId);
  /** One change of a computer at a time: a move, or this tab's size change. */
  const changing = (instanceId: string): boolean => moving(instanceId) || options.resizing(instanceId);

  /** Runs `ask` with the computer reserved from before its first await, or refuses while a change of it runs. */
  const reserved = async <T>(instanceId: string, ask: () => Promise<T>): Promise<T> => {
    if (changing(instanceId)) throw new Error(CLOUD_LANE_CHANGE_RUNNING_MESSAGE);
    reserving.add(instanceId);
    try {
      return await ask();
    } finally {
      reserving.delete(instanceId);
    }
  };

  const need = () => {
    const client = api();
    if (!client) throw new Error(`Sign in to ${BRAND.NAME} to change your ${BRAND.CLOUD_NAME} lanes.`);
    return client;
  };

  return {
    async changeTier(raw: unknown): Promise<CloudLaneJobSnapshot> {
      const args = raw && typeof raw === "object"
        ? raw as { instanceId?: unknown; sizeId?: unknown; timing?: unknown; diskGb?: unknown } & WebTierRequestInput
        : {};
      const instanceId = typeof args.instanceId === "string" ? args.instanceId.trim() : "";
      if (!instanceId) throw new Error("Name the computer.");
      const size = cloudSizeIdOf(args.sizeId);
      if (!size) throw new Error("Pick a size.");
      const client = need();
      return await reserved(instanceId, async () => {
        const [computer, account] = await Promise.all([client.computer(instanceId), client.account()]);
        const refusal = cloudResizeRefusal(computer);
        if (refusal) throw new Error(refusal);
        const catalog = cloudCatalogOf(account);
        const now = cloudTierOfShape({ type: computer.type, cpu: computer.resources?.cpu, memoryGb: computer.resources?.memory }, cloudAllSizes(catalog));
        // A computer at a size no longer offered can still grow its disk there.
        const tier = cloudTier(catalog, size) ?? (now?.id === size ? now : null);
        if (!tier) throw new Error(`${BRAND.CLOUD_NAME} doesn't offer that size now.`);
        if (cloudTierKindOf(computer.type) === tier.type) {
          // Its own job holds the computer from its first line, with no await between: it asks `moving` itself.
          reserving.delete(instanceId);
          return options.resizeInPlace({
            computer,
            tier,
            catalog,
            timing: args.timing === "now" ? "now" : "idle",
            diskGb: args.diskGb,
            request: { requestId: args.requestId, requestedByChat: args.requestedByChat, requestedByChatPin: args.requestedByChatPin },
          });
        }
        const request = webTierRequestOf(args);
        const record = await client.startMove(instanceId, {
          moveId: crypto.randomUUID(),
          to: tier.type === "vm" ? "full" : "standard",
          ...cloudSizeRequest(tier.id),
          origin: "person",
          timing: args.timing === "now" ? "now" : "idle",
          // The server keeps the request on the move's record, so any tab that follows it tells the chat.
          ...moveRequestFields(request),
        });
        publish(record);
        schedule();
        return laneJobOfMove(record);
      });
    },
    /** A move of this computer runs (as this tab last read it), or is being asked for. */
    moving,
    async listJobs(): Promise<CloudLaneJobSnapshot[]> {
      const moves = await api()?.moves().catch(() => null);
      const jobs = (moves ?? []).map((record) => follow(record));
      schedule();
      return jobs.filter((job) => !dismissed.has(job.jobId));
    },
    async cancelJob(raw: unknown): Promise<CloudLaneJobSnapshot | null> {
      const jobId = raw && typeof raw === "object" ? (raw as { jobId?: unknown }).jobId : null;
      if (typeof jobId !== "string" || !followed.has(jobId)) return null;
      const record = await need().cancelMove(jobId);
      publish(record);
      schedule();
      return laneJobOfMove(record);
    },
    async retryJob(raw: unknown): Promise<CloudLaneJobSnapshot | null> {
      const jobId = raw && typeof raw === "object" ? (raw as { jobId?: unknown }).jobId : null;
      const old = typeof jobId === "string" ? followed.get(jobId) : null;
      // Done, or its new computer was kept and there is no old one left to move again from.
      if (!old || isLive(old) || old.state === "done" || moveKeptTarget(old)) return old ? laneJobOfMove(old) : null;
      // Reserved: a Retry from a card that still shows an older failure starts no second change.
      return await reserved(old.sourceInstanceId, async () => {
        // A move that ended without moving: the same move again, with a new id (the same timing and request).
        const oldSize = cloudSizeOfFields(old);
        const record = await need().startMove(old.sourceInstanceId, {
          moveId: crypto.randomUUID(),
          to: old.to,
          ...(oldSize ? cloudSizeRequest(oldSize) : {}),
          origin: "person",
          ...(old.timing ? { timing: old.timing } : {}),
          ...moveRequestFields(webTierRequestOf(old)),
        });
        // The new card takes the failed one's place in every view.
        closeCard(old);
        publish(record);
        schedule();
        return laneJobOfMove(record);
      });
    },
    async dismissJob(raw: unknown): Promise<CloudLaneJobSnapshot | null> {
      const jobId = raw && typeof raw === "object" ? (raw as { jobId?: unknown }).jobId : null;
      if (typeof jobId !== "string") return null;
      dismissed.add(jobId);
      const record = followed.get(jobId);
      return record ? closeCard(record) : null;
    },
    onLaneJob(cb: (job: CloudLaneJobSnapshot) => void): () => void {
      listeners.add(cb);
      schedule();
      return () => {
        listeners.delete(cb);
        if (!wanted() && timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
    },
  };
}
