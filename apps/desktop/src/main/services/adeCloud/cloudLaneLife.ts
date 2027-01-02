import { sameRepositoryHere } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { markCloudLanePhase } from "../../sentry/ipcCallScope";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cloudCatalogOf, cloudShapeFor, type CloudShapeId } from "../../../shared/adeCloud";
import { isAdeCloudTargetId } from "../../../shared/adeCloud/binding";
import { cloudMachineLaneFactsOf, CLOUD_LANE_NAME_METADATA } from "../../../shared/cloudLaneLaunch";
import {
  CLOUD_LANE_CHANGE_RUNNING_MESSAGE,
  CLOUD_LANE_SAVE_WARNING_DETAIL,
  CLOUD_MOVE_LOST_MESSAGE,
  CLOUD_MOVE_UNDOING_DETAIL,
  cloudLaneJobIsLive,
  cloudLaneJobSizeFields,
  cloudLaneJobStageIds,
  type CloudLaneChangeTierArgs,
  type CloudLaneJobKind,
  type CloudLaneJobSnapshot,
  type CloudLaneJobStage,
  type CloudLaneJobStageId,
  cloudLaneJobGrowsDiskOnly,
} from "../../../shared/cloudLaneLife";
import {
  cloudTierRequestChatMachineKey,
  cloudTierRequestReportArgs,
  cloudTierRequestIdsOf,
  cloudTierRequestReportOfJob,
  cloudTierRequestProjectRef,
  createTierRequestTelling,
  type CloudTierRequestReport,
} from "../../../shared/cloudTierRequest";
import { cloudResizeRefusal } from "../../../shared/cloudMac";
import { cloudAllSizes, cloudSizeIdOf, cloudTier, cloudTierKindOf, cloudTierOfShape, type CloudTier } from "../../../shared/cloudTiers";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { sameMachineKey } from "../../../shared/machineAddress";
import { pickMachineProject } from "../../../shared/projectIdentity";
import type { ChatLaunchStageStatus, OpenProjectBinding, RemoteRuntimeActionRequest, RemoteRuntimeProjectRecord } from "../../../shared/types";
import { sanitizeRendererProjectBinding } from "../../../shared/projectBinding";
import { getErrorMessage } from "../shared/utils";
import { CLOUD_STOP_FOLLOWING, CloudMoveLost, CloudMoveTargetKept, CloudMoveUndone, moveCloudMachine, type CloudCopyDeps } from "./cloudMachineCopy";
import { CloudCreateCancelled } from "./cloudMachineCreator";
import { prepareStopCommand, shellJobId } from "../../../../../account-directory/src/cloud/computerCommands";
import type { CloudLaneBackup } from "../../../../../account-directory/src/cloud/contract";
import { CLOUD_MACHINE_KEY_METADATA, type createCloudMachines } from "./cloudMachines";
import type { CloudInstance, CloudLogger, CloudProvider } from "./cloudProvider";
import { createCloudLaneAccount } from "./cloudLaneAccount";
import { BRAND } from "../../../shared/brand";

/**
 * The life of an ADE Cloud lane's computer after its launch, in this app's
 * main process: so a tier change goes on with every window closed, and a
 * quit picks it up again at the next start.
 *
 * - Delete lane: the computer goes, and the lane with it (the lane lived on
 *   it). Never refused; the work check before says whether work was only
 *   there, so the person was warned ("Push all work to GitHub").
 * - Keep the lane on a fresh computer: refused while the agent works; the
 *   work (archived lanes too) is pushed and checked again (anything left keeps
 *   the computer), then the computer goes and the server keeps the lane as a
 *   lane without a computer. The next send starts a launch with the same lane
 *   id on its branch.
 * - A tier change: in place (`resize`) or to the other kind (`move`), with
 *   its own steps; the lane is Online only once ADE on the computer answers.
 *
 * Every call is account-level: it names a computer of the account by its
 * ADE Cloud id, never a project pin, and the main process acts on it.
 */

type MachinesApi = Pick<ReturnType<typeof createCloudMachines>, "run" | "runPushWork" | "account"> & {
  confirmDeleted?: (instanceId: string) => void;
};

/** Calls to a chat's machine by the chat's pin. */
export type CloudLaneChatCalls = {
  /** One runtime action through the pin: this computer's project for a local pin. */
  callAction: (pin: OpenProjectBinding, request: RemoteRuntimeActionRequest) => Promise<unknown>;
  /** The account machine a saved connection reaches (or reached, or now reaches after a move), or null. */
  machineKeyOf: (targetId: string) => string | null;
  /** The pin of a project on a connected machine, by its id or folder there. */
  resolveBinding: (targetId: string, projectId: string, rootPath: string) => Promise<OpenProjectBinding>;
};

export type CloudLaneLifeDeps = {
  recordsDir: string;
  machines: MachinesApi;
  client: () => Promise<CloudProvider>;
  /** A move's making, copying and renaming (the same deps the machine card's Move uses). */
  copyDeps: CloudCopyDeps;
  forgetMachineConnections: (machine: { machineKey: string | null; instanceId: string }) => void;
  /** Pairs with the machine when needed and connects; resolves once ADE there answers, with this app's target id. */
  connectMachine: (machineKey: string, options?: { forceReconnect?: boolean }) => Promise<{ targetId: string }>;
  /** Fast live busy check over an already-connected machine RPC (never dials/wakes); falls back to server exec on "unknown". */
  readLiveAgentWork?: ((machineKey: string) => Promise<"idle" | "busy" | "setup" | "unknown">) | null;
  /** Called synchronously once a move finishes copying/deleting so gone targets redirect and windows migrate immediately. */
  onLaneMoved?: (move: {
    laneId: string | null;
    laneName: string;
    from: { instanceId: string; machineKey: string | null };
    to: { instanceId: string; machineKey: string | null };
    at: string;
  }) => void;
  listProjects: (targetId: string) => Promise<RemoteRuntimeProjectRecord[]>;
  emit: (job: CloudLaneJobSnapshot) => void;
  /** The account's computers changed: every window reads them again. */
  changed: () => void;
  /** The account's lane backups of one computer: an asleep computer's work check reads them with no wake. */
  laneBackups?: ((machineKey: string) => Promise<CloudLaneBackup[]>) | null;
  /**
   * How the chat whose size request started a job is told how it ended
   * (`cloud.tier_request_answer` on that chat's own machine). Unset: nobody
   * is told.
   */
  chatCalls?: CloudLaneChatCalls | null;
  logger: CloudLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/** Adaptive poll cadence while waiting for the agent to become idle, and max wait bound. */
const IDLE_POLL_MS = [2_000, 3_000, 5_000, 10_000] as const;
const IDLE_WAIT_MAX_MS = 24 * 60 * 60_000;
/** A restart after a resize: a full computer took about two minutes. */
const RESTART_WAIT_MS = 15 * 60_000;
const RESTART_POLL_MS = 5_000;
/** How long a resize waits out a computer that is still changing state (going to sleep) before it fails. */
const RESIZE_BUSY_WAIT_MS = 2 * 60_000;
const RESIZE_BUSY_RETRY_MS = 5_000;
/** ADE on a computer that just started answers in well under this. */
const CONNECT_WAIT_MS = 10 * 60_000;
const CONNECT_RETRY_MS = 5_000;
/** A finished job's card stays this long, then its record goes. */
const FINISHED_JOB_KEEP_MS = 24 * 60 * 60_000;
/** How long a save covers a disk grow's restart: past it (a Retry), the chats are saved again first. */
const SAVE_FRESH_MS = 2 * 60_000;
/** How long a cancel of a move waits for ADE's answer (the server ends a step first) before it answers with the job as it is. */
const MOVE_CANCEL_WAIT_MS = 30_000;
const MOVE_STOPPED_MESSAGE = `The move already stopped. ${BRAND.NAME} is cleaning up.`;
/** A disk-only job that stopped after its save: its own note goes (a newer grow's note stays). */
const clearGrowNoteCommand = (jobId: string): string =>
  `f="$ADE_HOME/cloud/disk-grow.json"; grep -q '"jobId":"${shellJobId(jobId)}"' "$f" 2>/dev/null && rm -f "$f"; true`;

class JobStopped extends Error {}
class LaneProjectMissingError extends Error {}

type JobRecord = {
  v: 1;
  job: CloudLaneJobSnapshot;
  shape: CloudShapeId;
  targetType: "default" | "vm";
  /** A move's old computer's account key, kept after `job.machineKey` names the new one. */
  fromMachineKey?: string | null;
  /** The move runs on ADE's server: a quit mid-move follows it again on the next start, since it went on without this app. */
  serverMove?: boolean;
  /** Its id there: the last move started (a Retry starts another). An older record has none; its first move had the job's id. */
  serverMoveId?: string;
  /**
   * The agent's size request the person confirmed: its chat is told how the
   * job ended, on the chat's own machine (`pin`), and that it waits when it
   * does. `told` is what it was told last, so a restart doesn't tell it
   * again; a Retry clears it.
   */
  request?: {
    requestId: string;
    chatSessionId: string;
    pin: OpenProjectBinding;
    requestedFromLaneComputer?: boolean;
    told?: CloudTierRequestReport | null;
    /** Set when `TIER_REQUEST_TELL_RETRY_MS` exhausts so dismissing or superseding the job never resurrects `requestResumePending`. */
    tellFailed?: boolean;
  };
};

/** A finished job's card is closed: it leaves every view, and its record stays until it expires. */
const isDismissed = (job: CloudLaneJobSnapshot) => typeof job.dismissedAt === "string" && job.dismissedAt.length > 0;

function nowIsoFrom(now: () => number): string {
  return new Date(now()).toISOString();
}

/** The size a computer runs at, or null at one the catalog doesn't list. */
function tierOfInstance(instance: CloudInstance, tiers: readonly CloudTier[]): CloudTier | null {
  return cloudTierOfShape({ type: instance.type, cpu: instance.resources?.cpu, memoryGb: instance.resources?.memory }, tiers);
}

/**
 * The disk a resize grows to, or null to keep it. Only a resize grows the disk
 * (a move makes a new computer); never smaller than now, never past what the
 * size lets the disk grow to. The server checks the plan's disk again.
 */
function diskGrowOf(raw: unknown, input: { kind: CloudLaneJobKind; currentGb: number | null; tier: CloudTier }): number | null {
  if (raw == null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) throw new Error("Pick a disk size in whole GB.");
  if (input.kind !== "resize") throw new Error("A move makes a new computer. Grow its disk after the move.");
  if (input.currentGb == null) throw new Error(`${BRAND.CLOUD_NAME} didn't say how big this computer's disk is, so ${BRAND.NAME} can't grow it.`);
  if (raw <= input.currentGb) return null;
  if (input.tier.diskMaxGb != null && raw > input.tier.diskMaxGb) {
    throw new Error(`${input.tier.label} lets the disk grow to ${input.tier.diskMaxGb} GB.`);
  }
  return raw;
}

export function createCloudLaneLife(deps: CloudLaneLifeDeps) {
  const { logger } = deps;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowIso = () => nowIsoFrom(now);
  const jobs = new Map<string, JobRecord>();
  const running = new Map<string, AbortController>();
  /** Wake callbacks for jobs sleeping in `wait(...)`, so `promoteJobNow` and `cancelJob` wake at 0 ms. */
  const waitWakers = new Map<string, () => void>();
  const wakeWait = (jobId: string): void => {
    const wake = waitWakers.get(jobId);
    if (!wake) return;
    waitWakers.delete(jobId);
    wake();
  };
  const wait = (ms: number, signal: AbortSignal, jobId?: string): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (deps.sleep) {
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", done);
          if (jobId && waitWakers.get(jobId) === done) waitWakers.delete(jobId);
          resolve();
        };
        signal.addEventListener("abort", done, { once: true });
        if (jobId) waitWakers.set(jobId, done);
        void deps.sleep!(ms).then(done, done);
      });
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (jobId && waitWakers.get(jobId) === done) waitWakers.delete(jobId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      if (jobId) waitWakers.set(jobId, done);
    });
  };
  /** A running move's own stop, by job: a cancel before its copy asks ADE's server to take the new computer away. */
  const moveCancels = new Map<string, AbortController>();
  /** A cancel of a move waiting for its answer: true, cancelled; false, too late (the copy started). */
  const cancelSettles = new Map<string, (cancelled: boolean) => void>();
  const settleCancel = (jobId: string, cancelled: boolean): void => {
    const settle = cancelSettles.get(jobId);
    if (!settle) return;
    cancelSettles.delete(jobId);
    settle(cancelled);
  };
  /** Computers a tier change is being set up for, before its job exists: a second confirm is refused. */
  const reserving = new Set<string>();
  let disposed = false;

  // ---------------------------------------------------------------------------
  // Records
  // ---------------------------------------------------------------------------

  const recordPath = (jobId: string) => path.join(deps.recordsDir, `${jobId}.json`);

  const persist = (record: JobRecord): void => {
    const target = recordPath(record.job.jobId);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(deps.recordsDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      logger.warn?.("cloud.lane_job_persist_failed", { jobId: record.job.jobId, error: getErrorMessage(error) });
    }
  };

  const publish = (record: JobRecord): void => {
    record.job.updatedAt = nowIso();
    const pendingResume = record.job.phase === "online"
      && !isDismissed(record.job)
      && Boolean(record.request && deps.chatCalls)
      && record.request?.told !== "online"
      && record.request?.tellFailed !== true;
    if (pendingResume) record.job.requestResumePending = true;
    else if (record.job.requestResumePending) record.job.requestResumePending = false;
    persist(record);
    deps.emit(structuredClone(record.job));
    tellRequestingChat(record);
  };

  /** Jobs whose chat is being told now, one telling at a time per job (`createTierRequestTelling`). */
  const telling = createTierRequestTelling<CloudTierRequestReport>({
    onFailed: (error, { key, end, attempt, final }) => {
      logger.warn?.("cloud.lane_job_chat_tell_failed", { jobId: key, outcome: end, attempt, final, error: getErrorMessage(error) });
      if (final) {
        const record = jobs.get(key);
        if (record) {
          // A wait that couldn't be told is let go; the end is still told.
          if (record.request && end === "waiting") record.request.told = end;
          else {
            if (record.request) record.request.tellFailed = true;
            if (record.job.requestResumePending) record.job.requestResumePending = false;
          }
          persist(record);
          deps.emit(structuredClone(record.job));
        }
      }
    },
  });

  /**
   * The chat's pin to tell it through now. A pin that names no machine, or a
   * chat that moved with the lane, is reached by its machine key
   * (`cloudTierRequestChatMachineKey`): that machine is connected (paired and
   * woken when needed) and the chat's project found there. The ADE Cloud
   * tab's pin names the account's project, so it is found by that id or the
   * repository's origin (`cloudTierRequestProjectRef`).
   */
  const chatPinNow = async (record: JobRecord, pin: OpenProjectBinding, calls: CloudLaneChatCalls): Promise<OpenProjectBinding> => {
    const { job } = record;
    if (pin.kind !== "remote") return pin;
    const machineKey = cloudTierRequestChatMachineKey({
      pin,
      pinMachineKey: calls.machineKeyOf(pin.targetId),
      job,
      fromMachineKey: record.fromMachineKey ?? null,
      requestedFromLaneComputer: record.request?.requestedFromLaneComputer === true,
    });
    if (!machineKey) return pin;
    const { targetId } = await deps.connectMachine(machineKey);
    try {
      return await calls.resolveBinding(targetId, pin.projectId, pin.rootPath);
    } catch (error) {
      const project = pickMachineProject(await deps.listProjects(targetId), cloudTierRequestProjectRef(pin, job));
      if (!project) throw error;
      return await calls.resolveBinding(targetId, project.projectId, project.rootPath);
    }
  };

  /**
   * The job ended (or waits for the agent to be idle, so every screen's card
   * says the yes): the chat whose size request started it is told, on that
   * chat's own machine, whatever window shows it (none may). A machine
   * that can't take it now (asleep, restarting, a move's new computer still
   * pairing) is tried again a few times; a quit tries again at the next start.
   * Each try reads the job again: a Retry that runs is told when it ends, and
   * an end that comes while a try waits wakes it, so that end is told at
   * once. The chat's machine tells the agent once, by the card
   * (`tier_request_answer`).
   */
  const tellRequestingChat = (record: JobRecord): void => {
    const { job, request } = record;
    const calls = deps.chatCalls;
    if (!request || !calls || isDismissed(job) || request.tellFailed) return;
    telling.note(job.jobId, {
      read: () => (disposed ? null : cloudTierRequestReportOfJob(job)),
      tell: async (outcome) => {
        const pin = await chatPinNow(record, request.pin, calls);
        // To reach the chat can wake its machine. The change may have gone on (or its lane moved) by then.
        if (disposed || cloudTierRequestReportOfJob(job) !== outcome) return;
        await calls.callAction(pin, { domain: "cloud", action: "tier_request_answer", args: cloudTierRequestReportArgs(job, request) });
        logger.info?.("cloud.lane_job_chat_told", { jobId: job.jobId, outcome });
      },
      isTold: (outcome) => request.told === outcome,
      markTold: (outcome) => {
        request.told = outcome;
        if (job.requestResumePending) job.requestResumePending = false;
        persist(record);
        deps.emit(structuredClone(job));
      },
    });
  };

  const stageOf = (record: JobRecord, id: CloudLaneJobStageId): CloudLaneJobStage | null =>
    record.job.stages.find((stage) => stage.id === id) ?? null;

  const setStage = (record: JobRecord, id: CloudLaneJobStageId, status: ChatLaunchStageStatus, patch: { detail?: string | null; error?: string | null } = {}): void => {
    const stage = stageOf(record, id);
    if (!stage) return;
    stage.status = status;
    if (status === "running") {
      stage.startedAt ??= nowIso();
      stage.endedAt = null;
      stage.error = null;
    } else if (status !== "pending") {
      stage.endedAt = nowIso();
    }
    if (patch.detail !== undefined) stage.detail = patch.detail;
    if (patch.error !== undefined) stage.error = patch.error;
    publish(record);
  };

  const finished = (stage: CloudLaneJobStage | null) => stage?.status === "done" || stage?.status === "skipped" || stage?.status === "warning";

  // ---------------------------------------------------------------------------
  // Reads, delete lane, and keep the lane on a fresh computer (shared with
  // a brain's `cloud` actions, `cloudLaneAccount.ts`)
  // ---------------------------------------------------------------------------

  const account = createCloudLaneAccount({
    machines: deps.machines,
    client: deps.client,
    laneBackups: deps.laneBackups ?? null,
    readLiveAgentWork: deps.readLiveAgentWork ?? null,
    forgetMachineConnections: deps.forgetMachineConnections,
    changed: deps.changed,
    // A tier change mid-way would make a computer the delete or free doesn't know.
    busy: (instanceId) => Array.from(jobs.values()).some((record) => cloudLaneJobIsLive(record.job) && record.job.instanceId === instanceId),
    disposed: () => disposed,
    logger,
    now,
    sleep,
  });
  const { readInstance, workState, agentWork, forgetConnections, deleteLane, freeLane, lanesWithoutComputer, forgetLaneWithoutComputer, archiveLane, deletedLanes, restoreDeletedLane, removeDeletedLane } = account;

  // ---------------------------------------------------------------------------
  // Tier change
  // ---------------------------------------------------------------------------

  const assertActive = (record: JobRecord, signal: AbortSignal): void => {
    if (signal.aborted || disposed || record.job.phase === "cancelled") throw new JobStopped();
  };

  /** True when nothing the agent does keeps the computer busy (prefers live RPC over server exec; asleep counts as idle; unknown is busy). */
  const agentIdle = async (record: JobRecord): Promise<boolean> =>
    (await agentWork(record.job.instanceId, record.job.machineKey)) === "idle";

  /** Save work, its first half: the step runs from here, and waits for the agent when the timing says so. */
  const waitForAgent = async (record: JobRecord, signal: AbortSignal): Promise<void> => {
    const job = record.job;
    const activeSaveDetail = cloudLaneJobGrowsDiskOnly(job) ? "Saving the chats" : "Stopping the running turn";
    const saveDetail = job.timing === "idle" ? "Waiting for the agent to finish" : activeSaveDetail;
    setStage(record, "save", "running", { detail: saveDetail });
    if (job.timing === "idle") {
      job.phase = "waiting";
      publish(record);
      const since = now();
      let pollIndex = 0;
      while (job.timing === "idle" && !(await agentIdle(record))) {
        assertActive(record, signal);
        if (job.timing !== "idle") break;
        if (now() - since > IDLE_WAIT_MAX_MS) throw new Error("The agent didn't finish within a day. Change the size now, or try again later.");
        const delayMs = IDLE_POLL_MS[Math.min(pollIndex, IDLE_POLL_MS.length - 1)]!;
        pollIndex += 1;
        await wait(delayMs, signal, job.jobId);
        assertActive(record, signal);
      }
      assertActive(record, signal);
      if (stageOf(record, "save")?.detail === "Waiting for the agent to finish") {
        setStage(record, "save", "running", { detail: activeSaveDetail });
      }
    }
    assertActive(record, signal);
    job.phase = "running";
  };

  /**
   * Save work, its second half: stops what still runs and writes the saved
   * chat copy, so the chats read the same while the computer restarts or
   * moves. The step ends here.
   */
  const saveChats = async (record: JobRecord): Promise<void> => {
    const job = record.job;
    const client = await deps.client();
    const instance = await client.getInstance(job.instanceId);
    if (instance.status === "running") {
      const ran = await client.exec(job.instanceId, prepareStopCommand(cloudLaneJobGrowsDiskOnly(job) ? { gb: job.diskGb, jobId: job.jobId } : null), { timeoutMs: 90_000, onlyIfRunning: true }).catch((error: unknown) => {
        logger.warn?.("cloud.lane_job_prepare_stop_failed", { jobId: job.jobId, error: getErrorMessage(error) });
        return null;
      });
      setStage(record, "save", ran?.exitCode === 0 ? "done" : "warning", { detail: ran?.exitCode === 0 ? null : CLOUD_LANE_SAVE_WARNING_DETAIL });
      return;
    }
    setStage(record, "save", "done", { detail: "Asleep, nothing running" });
  };

  /** Save work: waits for the agent (or stops its turn), then writes the saved chat copy. */
  const runSave = async (record: JobRecord, signal: AbortSignal): Promise<void> => {
    await waitForAgent(record, signal);
    await saveChats(record);
    // A cancel during the save's exec stops the job here, before the size changes.
    assertActive(record, signal);
  };

  const waitForRunning = async (record: JobRecord, signal: AbortSignal, instanceId: string): Promise<void> => {
    const client = await deps.client();
    const since = now();
    for (;;) {
      assertActive(record, signal);
      const instance = await client.getInstance(instanceId).catch((error: unknown) => {
        // Read again on the next round, until the wait runs out.
        logger.warn?.("cloud.lane_job_read_failed", { jobId: record.job.jobId, instanceId, error: getErrorMessage(error) });
        return null;
      });
      if (instance?.status === "running") return;
      if (instance?.status === "failed") throw new Error(`${BRAND.CLOUD_NAME} couldn't start the computer again.`);
      // A resize leaves it asleep on some sizes: wake it, as a send would.
      if (instance && (instance.status === "sleeping" || instance.status === "stopped")) {
        await client.startInstance(instanceId, { wakeReason: "manual_wake", clientSurface: "desktop" }).catch((error: unknown) => {
          logger.warn?.("cloud.lane_job_wake_failed", { jobId: record.job.jobId, instanceId, error: getErrorMessage(error) });
        });
      }
      if (now() - since > RESTART_WAIT_MS) throw new Error("The computer didn't start again in time.");
      await wait(RESTART_POLL_MS, signal, record.job.jobId);
    }
  };

  /** Start ADE, then Connect: Online only once ADE on the computer answers an RPC and has the lane's project. */
  const runConnect = async (record: JobRecord, signal: AbortSignal): Promise<void> => {
    const job = record.job;
    if (!finished(stageOf(record, "start"))) {
      setStage(record, "start", "running");
      await waitForRunning(record, signal, job.instanceId);
      setStage(record, "start", "done");
    }
    setStage(record, "connect", "running");
    const machineKey = job.machineKey;
    if (!machineKey) throw new Error(`${BRAND.NAME} couldn't tell which machine the computer is in your account.`);
    const since = now();
    let attempt = 0;
    let lastError: unknown = null;
    for (;;) {
      assertActive(record, signal);
      try {
        // An in-place resize keeps the same machine key; tear down any stale socket from
        // before the reboot (and on retries for any kind) before verifying an RPC answers.
        const forceReconnect = job.kind === "resize" || attempt > 0;
        const { targetId } = forceReconnect
          ? await deps.connectMachine(machineKey, { forceReconnect: true })
          : await deps.connectMachine(machineKey);
        const projects = await deps.listProjects(targetId);
        if (job.projectOrigin) {
          const has = projects.some((project) => project.exists !== false && sameRepositoryHere(normalizeGitRemoteIdentity(project.gitOriginUrl), job.projectOrigin));
          if (!has) throw new LaneProjectMissingError(`${BRAND.NAME} on the computer answers, but the lane's project isn't there.`);
        }
        break;
      } catch (error) {
        if (error instanceof LaneProjectMissingError || error instanceof JobStopped) throw error;
        lastError = error;
        attempt += 1;
        if (now() - since > CONNECT_WAIT_MS) throw new Error(`${BRAND.NAME} couldn't connect to the computer: ${getErrorMessage(lastError).replace(/\.$/, "")}.`);
        await wait(CONNECT_RETRY_MS, signal, job.jobId);
      }
    }
    setStage(record, "connect", "done");
  };

  const runResize = async (record: JobRecord, signal: AbortSignal): Promise<void> => {
    if (finished(stageOf(record, "resize"))) return;
    const diskGb = record.job.diskGb ?? null;
    if (diskGb) {
      // `computerIdle` tells the server the work is saved: only right after this job's save.
      // A Retry saves again first, so nothing started since is cut. A save that only warned
      // (a stuck brain) goes on, as a size change always did: the person chose to restart now.
      const save = stageOf(record, "save");
      const fresh = (save?.status === "done" || save?.status === "warning")
        && save.endedAt != null && now() - Date.parse(save.endedAt) < SAVE_FRESH_MS;
      if (!fresh) await runSave(record, signal);
    }
    setStage(record, "resize", "running", { detail: diskGb ? `With a ${diskGb} GB disk` : null });
    assertActive(record, signal);
    // A computer still going to sleep (or still saving a Mac's drive) answers
    // `try_again` (`retryLater`): that passes on its own, so the step waits it
    // out instead of failing the job the person just approved.
    const since = now();
    for (;;) {
      const result = await deps.machines.run({
        action: "resize",
        instanceId: record.job.instanceId,
        shape: record.shape,
        ...(diskGb ? { disk: diskGb, computerIdle: true } : {}),
      });
      if (result.ok) break;
      if (!result.retryLater || now() - since > RESIZE_BUSY_WAIT_MS) throw new Error(result.message);
      logger.info?.("cloud.lane_job_resize_busy_retry", { jobId: record.job.jobId, waitedMs: now() - since });
      await wait(RESIZE_BUSY_RETRY_MS, signal, record.job.jobId);
      assertActive(record, signal);
    }
    setStage(record, "resize", "done");
    deps.changed();
  };

  /** The lane's name on the new computer: one lane, one name. */
  const nameMovedComputer = async (record: JobRecord, name: string | null): Promise<void> => {
    const job = record.job;
    if (!job.laneName || name === job.laneName) return;
    const client = await deps.client();
    await client.setInstanceName(job.instanceId, job.laneName).catch((error: unknown) => {
      logger.warn?.("cloud.lane_job_rename_failed", { jobId: job.jobId, instanceId: job.instanceId, error: getErrorMessage(error) });
    });
    if (job.machineKey) {
      await deps.copyDeps.renameMachine(job.machineKey, job.laneName).catch((error: unknown) => {
        logger.warn?.("cloud.lane_job_machine_rename_failed", { jobId: job.jobId, error: getErrorMessage(error) });
      });
    }
  };

  /** The old computer of a move is deleted: nothing here reaches for it again. */
  const sourceGone = (record: JobRecord): void => {
    deps.machines.confirmDeleted?.(record.job.fromInstanceId);
    forgetConnections(record.fromMachineKey ?? null, record.job.fromInstanceId);
  };

  /** The lane's chats follow it to the new computer, once that one has joined. */
  const tellMoved = (record: JobRecord): void => {
    const { job, fromMachineKey } = record;
    if (!fromMachineKey || !job.machineKey || sameMachineKey(fromMachineKey, job.machineKey)) return;
    deps.onLaneMoved?.({
      laneId: job.laneId,
      laneName: job.laneName,
      from: { instanceId: job.fromInstanceId, machineKey: fromMachineKey },
      to: { instanceId: job.instanceId, machineKey: job.machineKey },
      at: nowIso(),
    });
  };

  /** A stopped move's steps past the copy didn't hold: the copy is the step it stopped at (or is being undone from). */
  const reopenCopy = (record: JobRecord): void => {
    const copy = stageOf(record, "copy");
    if (!finished(copy)) return;
    Object.assign(copy!, { status: "running", detail: null, endedAt: null });
    Object.assign(stageOf(record, "start") ?? {}, { status: "pending", detail: null, error: null, startedAt: null, endedAt: null });
  };

  /** The step a move is on, or stopped at, as the web names it (`activeStageOf`): the new computer until the copy begins, the old one after it. */
  const moveStepOf = (record: JobRecord): CloudLaneJobStageId => {
    const copy = stageOf(record, "copy");
    return finished(copy) ? "remove" : copy?.status === "running" ? "copy" : "computer";
  };

  /** These steps as before the job began. */
  const resetStages = (record: JobRecord, ids: readonly CloudLaneJobStageId[]): void => {
    for (const id of ids) {
      const stage = stageOf(record, id);
      if (stage) Object.assign(stage, { status: "pending", detail: null, error: null, startedAt: null, endedAt: null });
    }
  };

  /** No move of the job is on ADE's server any more, and the lane is on its old computer: the job names that one again. */
  const nameSource = (record: JobRecord): void => {
    record.serverMove = false;
    if (record.job.instanceId !== record.job.fromInstanceId) {
      record.job.instanceId = record.job.fromInstanceId;
      record.job.machineKey = record.fromMachineKey ?? null;
    }
    deps.changed();
  };

  /**
   * ADE's server undid the move: the lane is on its old computer, and the new
   * one is gone. The job names the old one again, for the card, a Retry (a
   * new move, once the agent is idle where the change waits for that) and
   * what tells the asking chat.
   */
  const backOnSource = (record: JobRecord): void => {
    reopenCopy(record);
    nameSource(record);
  };

  /** With no word of how a move ended: whether the old computer is gone and the new one is there. */
  const laneArrived = async (record: JobRecord): Promise<boolean> => {
    const { instanceId, fromInstanceId } = record.job;
    if (instanceId === fromInstanceId) return false;
    const [from, to] = await Promise.all([readInstance(fromInstanceId), readInstance(instanceId)]);
    return (!from || from.status === "deleted") && to != null && to.status !== "deleted";
  };

  /**
   * After a quit between the copy and the old computer's delete: the job
   * already names the new computer. The old one goes now (or is left with a
   * warning), and the new one takes the lane's name. Only a move this app ran
   * deletes here: ADE's server deletes for its own, and may have undone it
   * since, when the old computer holds the only copy.
   */
  const finishMoveAfterCopy = async (record: JobRecord): Promise<void> => {
    const job = record.job;
    if (!finished(stageOf(record, "remove")) && job.fromInstanceId !== job.instanceId) {
      setStage(record, "remove", "running");
      const old = await readInstance(job.fromInstanceId);
      const result = !old || old.status === "deleted"
        ? { ok: true }
        : record.serverMove
          ? { ok: false }
          // The new computer has the lane's work: the copy is done.
          : await deps.machines.run({ action: "delete", instanceId: job.fromInstanceId, machineKey: record.fromMachineKey ?? null, moved: true });
      if (result.ok) {
        sourceGone(record);
        tellMoved(record);
      }
      setStage(record, "remove", result.ok ? "done" : "warning", {
        detail: result.ok ? null : `The old computer is still there. Delete it from Settings › ${BRAND.CLOUD_NAME}`,
      });
    }
    await nameMovedComputer(record, null);
    deps.changed();
  };

  /** `resumed`: this app opened again and goes on with the job, with no word from the person. */
  const runMove = async (record: JobRecord, signal: AbortSignal, resumed: boolean): Promise<void> => {
    // A Retry or a restart goes on where the move was: with the copy begun, its new computer is made.
    if (!finished(stageOf(record, "computer"))) setStage(record, "computer", stageOf(record, "copy")?.status === "pending" ? "running" : "done");
    if (finished(stageOf(record, "copy")) && (!record.serverMove || finished(stageOf(record, "remove")))) {
      await finishMoveAfterCopy(record);
      return;
    }
    const job = record.job;
    assertActive(record, signal);
    // The chats' save runs while the new computer is made (it took as long,
    // one after the other): on ADE's server, or here for a move run from here.
    // The copy starts only after both.
    let saveBeside = !finished(stageOf(record, "save"));
    const beginSaveBeside = () => setStage(record, "save", "running", { detail: job.timing === "now" ? "Stopping the running turn" : "Saving the chats" });
    if (saveBeside) beginSaveBeside();
    const settleSave = (status: "done" | "warning") => {
      if (stageOf(record, "save")?.status === "running") setStage(record, "save", status, { detail: status === "done" ? null : CLOUD_LANE_SAVE_WARNING_DETAIL });
    };
    /** ADE's server reports its save (`saveState`); an older one doesn't. */
    let serverSaid = false;
    const controller = new AbortController();
    moveCancels.set(job.jobId, controller);
    // With its reason: a quit only stops the following (`CLOUD_STOP_FOLLOWING`), any other abort is a Cancel.
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const known = record.serverMoveId != null || !record.serverMove;
    let result: Awaited<ReturnType<typeof moveCloudMachine>>;
    try {
      result = await moveCloudMachine(deps.copyDeps, {
        instanceId: job.fromInstanceId,
        machineKey: record.fromMachineKey ?? job.machineKey,
        to: record.targetType === "vm" ? "vm" : "box",
        shape: record.shape,
        requestId: job.jobId,
        madeByChat: job.requestedByChat,
      }, (progress) => {
        // The new computer joined: its lines name it from here on.
        if (progress.stage === "joining" && progress.instanceId) {
          if (stageOf(record, "computer")?.status === "running") setStage(record, "computer", "done");
          // The copy starts after the save: until then (the old computer still saves), nothing more.
          if (!/^Copying/.test(progress.message)) return;
          // An older server doesn't say when its save ended: before the copy.
          if (!serverSaid) settleSave("done");
          // A cancel asked for now is too late: the move goes on.
          settleCancel(job.jobId, false);
          if (stageOf(record, "copy")?.status === "pending") setStage(record, "copy", "running", { detail: progress.message });
          return;
        }
        const active = stageOf(record, "copy")?.status === "running" ? "copy" : "computer";
        const stage = stageOf(record, active);
        if (stage && stage.detail !== progress.message) setStage(record, active, "running", { detail: progress.message });
      }, {
        signal: controller.signal,
        // A save done before (a Retry after it) isn't run again, unless another move starts (`onStartAgain`).
        ...(saveBeside ? {} : { save: false }),
        onSave: (state: "running" | "done" | "warning") => {
          serverSaid = true;
          if (state !== "running") settleSave(state);
        },
        saveHere: async () => {
          if (saveBeside) await saveChats(record);
        },
        onStartAgain: async (lost) => {
          // One this app knew was undone: `retryJob` reset its steps, and the agent was waited for already.
          if (!record.serverMove) return;
          if (lost) {
            // It may have ended well meanwhile: with no old computer there is nothing to move again.
            const old = await readInstance(job.fromInstanceId);
            if (!old || old.status === "deleted") throw new CloudMoveLost(CLOUD_MOVE_LOST_MESSAGE);
          }
          // Followed last when it still ran, so the job may name its new computer and call the save and the copy done. The
          // lane stayed on the old one and worked on: the steps start over, the wait for the agent with them.
          nameSource(record);
          resetStages(record, job.stages.map((stage) => stage.id));
          await waitForAgent(record, signal);
          saveBeside = true;
          beginSaveBeside();
          setStage(record, "computer", "running");
        },
        ...(record.serverMove || record.serverMoveId
          ? { serverMove: { moveId: record.serverMoveId ?? job.jobId, again: !(resumed && record.serverMove) } }
          : {}),
        onServer: (moveId) => {
          // Another move than the job's last one, which left the lane where it was. Its copy is still to come, so it can be cancelled.
          if (moveId !== (record.serverMoveId ?? job.jobId)) {
            nameSource(record);
            resetStages(record, ["copy", "start"]);
            if (stageOf(record, "computer")?.status !== "running") setStage(record, "computer", "running");
          }
          record.serverMove = true;
          record.serverMoveId = moveId;
          persist(record);
        },
        onUndoing: (cancelled) => {
          if (job.undoing) return;
          job.undoing = true;
          // A cancel that worked is answered now; the job ends with the undo.
          settleCancel(job.jobId, cancelled);
          reopenCopy(record);
          setStage(record, moveStepOf(record), "running", { detail: CLOUD_MOVE_UNDOING_DETAIL });
        },
        // Saved before the old computer is deleted: a quit from here on goes
        // on from the new computer, and Retry never starts from a deleted one.
        onCopied: (target) => {
          if (stageOf(record, "computer")?.status === "running") setStage(record, "computer", "done");
          job.instanceId = target.instanceId;
          job.machineKey = target.machineKey ?? null;
          // ADE on the new computer registered the lane's project during the copy.
          const start = stageOf(record, "start");
          if (start) Object.assign(start, { status: "done", endedAt: nowIso() });
          // One write: the copy done together with the new computer's identity.
          setStage(record, "copy", "done", { detail: null });
        },
      });
    } catch (error) {
      // An older record doesn't say which of its moves it followed last, so a failed one may not be the one that counts.
      const unsure = error instanceof CloudMoveLost || (error instanceof CloudMoveUndone && !known);
      if (unsure && await laneArrived(record)) return await finishMoveAfterCopy(record);
      if (error instanceof CloudMoveUndone || error instanceof CloudMoveLost) backOnSource(record);
      else if (error instanceof CloudMoveTargetKept) reopenCopy(record);
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
      moveCancels.delete(job.jobId);
    }
    settleSave("done");
    settleCancel(job.jobId, false);
    if (stageOf(record, "computer")?.status === "running") setStage(record, "computer", "done");
    if (stageOf(record, "copy")?.status !== "done") setStage(record, "copy", "done", { detail: null });
    job.instanceId = result.instanceId;
    job.machineKey = result.machineKey ?? null;
    if (result.sourceDeleted) sourceGone(record);
    tellMoved(record);
    if (stageOf(record, "start")?.status !== "done") setStage(record, "start", "done");
    setStage(record, "remove", result.sourceDeleted ? "done" : "warning", {
      detail: result.sourceDeleted ? null : `The old computer is still there. Delete it from Settings › ${BRAND.CLOUD_NAME}`,
    });
    await nameMovedComputer(record, result.name);
    deps.changed();
  };

  /**
   * A disk-only job that stopped after its save (a failed resize, a cancel)
   * leaves the computer's grow note, which would read the next restart as a
   * disk grow. The save's exec has ended by then (it's awaited), so the note
   * is there to remove.
   */
  const clearGrowNote = async (record: JobRecord): Promise<void> => {
    if (disposed) return;
    const job = record.job;
    if (!cloudLaneJobGrowsDiskOnly(job) || finished(stageOf(record, "resize")) || stageOf(record, "save")?.status === "pending") return;
    await deps.client().then(async (client) => {
      const current = await client.getInstance(job.instanceId).catch(() => null);
      if (current?.status !== "running") return;
      await client.exec(job.instanceId, clearGrowNoteCommand(job.jobId), { timeoutMs: 20_000, onlyIfRunning: true });
    }).catch((error: unknown) => {
      logger.warn?.("cloud.lane_job_grow_note_left", { jobId: job.jobId, error: getErrorMessage(error) });
    });
    // The save wrote the note; without it that save no longer counts. A Retry
    // saves again (writing the note again), or its restart isn't a disk grow
    // and the chats it stops stay stopped when "Continue chats" is off.
    setStage(record, "save", "pending");
  };

  /** A move's save that a failure or a quit cut: pending again, so a Retry saves. */
  const resetRunningSave = (record: JobRecord): void => {
    const save = stageOf(record, "save");
    if (save?.status === "running") Object.assign(save, { status: "pending", detail: null, startedAt: null, endedAt: null });
  };

  const runJob = async (record: JobRecord, resumed = false): Promise<void> => {
    const job = record.job;
    if (running.has(job.jobId)) return;
    const controller = new AbortController();
    running.set(job.jobId, controller);
    const signal = controller.signal;
    let active: CloudLaneJobStageId = "save";
    try {
      job.error = null;
      delete job.undoing;
      if (!finished(stageOf(record, "save"))) {
        active = "save";
        // A move saves while it makes the new computer (`runMove`): only its
        // wait for the agent runs here, and not again for a move ADE's server
        // already took (followed again after a quit).
        if (job.kind === "move") {
          if (!record.serverMove) await waitForAgent(record, signal);
        } else {
          await runSave(record, signal);
        }
      }
      job.phase = "running";
      publish(record);
      if (job.kind === "resize") {
        active = "resize";
        await runResize(record, signal);
      } else {
        active = "computer";
        await runMove(record, signal, resumed);
      }
      delete job.undoing;
      active = finished(stageOf(record, "start")) ? "connect" : "start";
      await runConnect(record, signal);
      job.phase = "online";
      job.endedAt = nowIso();
      publish(record);
      logger.info?.("cloud.lane_job_online", { jobId: job.jobId, kind: job.kind, toSizeId: job.toSizeId });
    } catch (error) {
      // Kept through a quit: the next start of the app reads the move again.
      if (!disposed) delete job.undoing;
      await clearGrowNote(record);
      // A move cancelled before its copy (here with `cancelJob`, or from another
      // device on ADE's server): its new computer was taken away.
      if (error instanceof CloudCreateCancelled && job.kind === "move" && !disposed) {
        job.phase = "cancelled";
        job.endedAt = nowIso();
        for (const stage of job.stages) {
          if (stage.status === "running") Object.assign(stage, { status: "skipped", endedAt: job.endedAt });
        }
        publish(record);
        settleCancel(job.jobId, true);
        logger.info?.("cloud.lane_job_cancelled", { jobId: job.jobId, kind: job.kind });
        return;
      }
      if (error instanceof JobStopped || disposed) return;
      if (job.kind === "move" && active === "computer") {
        active = moveStepOf(record);
        // Past it, the new computer was made: only the step that stopped is left open.
        if (active !== "computer" && !finished(stageOf(record, "computer"))) setStage(record, "computer", "done");
      }
      // A save cut by the move's failure runs again on Retry.
      if (job.kind === "move" && active !== "save") resetRunningSave(record);
      const message = getErrorMessage(error);
      if (error instanceof CloudMoveTargetKept) {
        // The old computer is gone and the new one has the lane: the job names it from here on.
        job.keptTarget = error.target;
        job.instanceId = error.target.instanceId;
        job.machineKey = error.target.machineKey;
        sourceGone(record);
        tellMoved(record);
        deps.changed();
      }
      job.phase = "failed";
      job.error = message;
      const stage = stageOf(record, active);
      if (stage) {
        stage.status = "failed";
        stage.error = message;
        stage.endedAt = nowIso();
      }
      publish(record);
      logger.warn?.("cloud.lane_job_failed", { jobId: job.jobId, kind: job.kind, stage: active, error: message });
    } finally {
      running.delete(job.jobId);
      // A cancel still waiting when the run ended any other way: answered, so a later one asks again.
      settleCancel(job.jobId, job.phase === "cancelled");
    }
  };

  /**
   * One change of a computer at a time: a live job on it (the computer it is
   * on now, or the one a move started from), or one being set up for it.
   */
  const changeRunsOn = (instanceId: string): boolean =>
    reserving.has(instanceId) || Array.from(jobs.values()).some((record) => cloudLaneJobIsLive(record.job)
      && (record.job.instanceId === instanceId || record.job.fromInstanceId === instanceId));

  const changeTier = async (raw: CloudLaneChangeTierArgs): Promise<CloudLaneJobSnapshot> => {
    const instanceId = typeof raw?.instanceId === "string" ? raw.instanceId.trim() : "";
    if (!instanceId) throw new Error("Name the computer.");
    if (!cloudSizeIdOf(raw?.sizeId)) throw new Error("Pick a size.");
    const timing = raw.timing === "now" ? "now" : "idle";
    // Reserved before the first await: two confirms at once never start two jobs.
    if (changeRunsOn(instanceId)) throw new Error(CLOUD_LANE_CHANGE_RUNNING_MESSAGE);
    reserving.add(instanceId);
    try {
      return await startTierChange(raw, instanceId, timing);
    } finally {
      reserving.delete(instanceId);
    }
  };

  const startTierChange = async (raw: CloudLaneChangeTierArgs, instanceId: string, timing: "now" | "idle"): Promise<CloudLaneJobSnapshot> => {
    const instance = await readInstance(instanceId);
    if (!instance) throw new Error(`${BRAND.CLOUD_NAME} has no such computer.`);
    const refusal = cloudResizeRefusal(instance);
    if (refusal) throw new Error(refusal);
    // A borrowed runner mid-move or restart is fenced: no second job until it settles.
    if (instance.runnerBusy) throw new Error("This runner is changing size. Try again when it finishes.");
    markCloudLanePhase("read_catalog");
    const catalog = cloudCatalogOf(await deps.machines.account().catch((error: unknown) => {
      logger.warn?.("cloud.lane_job_account_read_failed", { instanceId, error: getErrorMessage(error) });
      return null;
    }));
    const from = tierOfInstance(instance, cloudAllSizes(catalog));
    // A computer at a size no longer offered can still grow its disk there.
    const tier = cloudTier(catalog, raw.sizeId) ?? (from?.id === cloudSizeIdOf(raw.sizeId) ? from : null);
    if (!tier) throw new Error(`${BRAND.CLOUD_NAME} doesn't offer that size now.`);
    const shape = cloudShapeFor({ cpu: tier.cpu, memoryGb: tier.memoryGb });
    if (!shape) throw new Error(`${BRAND.NAME} can't make that size.`);
    const kind: CloudLaneJobKind = cloudTierKindOf(instance.type) === tier.type ? "resize" : "move";
    const diskGb = diskGrowOf(raw.diskGb, { kind, currentGb: instance.resources?.disk ?? null, tier });
    // The same size with a bigger disk is a disk grow (the Android pane's Grow the disk): the same steps.
    if (from?.id === tier.id && diskGb == null) throw new Error(`It's already ${tier.label}.`);
    const lane = cloudMachineLaneFactsOf(instance.metadata);
    const { requestId, requestedByChat } = cloudTierRequestIdsOf(raw);
    const startedAt = nowIso();
    const job: CloudLaneJobSnapshot = {
      jobId: randomUUID(),
      kind,
      timing,
      instanceId,
      fromInstanceId: instanceId,
      machineKey: instance.metadata[CLOUD_MACHINE_KEY_METADATA] ?? null,
      laneId: lane?.laneId ?? null,
      laneName: lane?.laneName ?? instance.metadata[CLOUD_LANE_NAME_METADATA] ?? instance.name ?? instanceId,
      projectOrigin: lane?.projectOrigin ?? null,
      ...cloudLaneJobSizeFields(from?.id ?? null, tier.id),
      phase: timing === "idle" ? "waiting" : "running",
      stages: cloudLaneJobStageIds(kind).map((id) => ({ id, status: "pending", detail: null, error: null, startedAt: null, endedAt: null })),
      error: null,
      requestedByChat,
      requestId,
      diskGb,
      startedAt,
      updatedAt: startedAt,
      endedAt: null,
    };
    // No icon: a call through the pin needs none, and the record stays small.
    const chatPin = sanitizeRendererProjectBinding(raw.requestedByChatPin, () => null);
    const pinMachineKey = chatPin?.kind === "remote" ? deps.chatCalls?.machineKeyOf(chatPin.targetId) ?? null : null;
    const requestedFromLaneComputer = chatPin?.kind === "remote" && (
      isAdeCloudTargetId(chatPin.targetId)
      || sameMachineKey(pinMachineKey, job.machineKey)
      || (typeof chatPin.hostname === "string" && chatPin.hostname.trim().toLowerCase() === instanceId.toLowerCase())
    );
    const record: JobRecord = {
      v: 1,
      job,
      shape: shape.id,
      targetType: tier.type,
      fromMachineKey: job.machineKey,
      ...(requestId && requestedByChat && chatPin
        ? { request: { requestId, chatSessionId: requestedByChat, pin: chatPin, ...(requestedFromLaneComputer ? { requestedFromLaneComputer: true } : {}) } }
        : {}),
    };
    // A new change replaces what an older one of this lane left on screen (a
    // failure, a finish): one job per lane in view, and an old failure never
    // stands in front of the next change.
    for (const older of jobs.values()) {
      if (cloudLaneJobIsLive(older.job) || isDismissed(older.job)) continue;
      const sameLane = (job.laneId != null && older.job.laneId === job.laneId)
        || older.job.instanceId === instanceId || older.job.fromInstanceId === instanceId;
      if (!sameLane) continue;
      older.job.dismissedAt = startedAt;
      publish(older);
    }
    jobs.set(job.jobId, record);
    publish(record);
    logger.info?.("cloud.lane_job_started", { jobId: job.jobId, kind, timing, toSizeId: tier.id });
    void runJob(record);
    return structuredClone(job);
  };

  const retryJob = async (args: { jobId: string }): Promise<CloudLaneJobSnapshot | null> => {
    const record = jobs.get(args?.jobId);
    if (!record) return null;
    // A move that kept its new computer has no old one left to move again from.
    if (record.job.phase !== "failed" || record.job.keptTarget) return structuredClone(record.job);
    // A card that still shows this older failure while a newer change runs: its Retry would start a second one.
    if (changeRunsOn(record.job.instanceId) || changeRunsOn(record.job.fromInstanceId)) throw new Error(CLOUD_LANE_CHANGE_RUNNING_MESSAGE);
    for (const stage of record.job.stages) {
      if (stage.status === "failed") {
        stage.status = "pending";
        stage.error = null;
      }
    }
    // A failed move took its new computer away and left the old one as it
    // was: it runs again from the start of the move. The old computer worked
    // on since, so its chats are saved again, except for a move that may
    // still run on ADE's server: that one is followed (`onStartAgain`).
    if (record.job.kind === "move" && !finished(stageOf(record, "copy"))) {
      resetStages(record, [...(record.serverMove ? [] : ["save" as const]), "computer", "copy"]);
    }
    // A failed compute resize runs its save fresh so any work started since isn't cut unsaved.
    if (record.job.kind === "resize" && !finished(stageOf(record, "resize"))) resetStages(record, ["save"]);
    record.job.phase = "running";
    record.job.endedAt = null;
    record.job.dismissedAt = null;
    record.job.requestResumePending = false;
    // Its next end is told again (the chat's card tells the agent a repeat of the same end once).
    if (record.request) {
      record.request.told = null;
      record.request.tellFailed = false;
    }
    publish(record);
    void runJob(record);
    return structuredClone(record.job);
  };

  /** Promotes a waiting ("when idle") job to run right now, waking its idle poll at 0 ms. */
  const promoteJobNow = async (args: { jobId: string }): Promise<CloudLaneJobSnapshot | null> => {
    const record = jobs.get(args?.jobId);
    if (!record) return null;
    if (record.job.phase !== "waiting") return structuredClone(record.job);
    record.job.timing = "now";
    record.job.phase = "running";
    const save = stageOf(record, "save");
    if (save && save.status === "running") {
      save.detail = cloudLaneJobGrowsDiskOnly(record.job) ? "Saving the chats" : "Stopping the running turn";
    }
    publish(record);
    wakeWait(record.job.jobId);
    logger.info?.("cloud.lane_job_promoted_now", { jobId: record.job.jobId, kind: record.job.kind });
    return structuredClone(record.job);
  };

  /**
   * A move's cancel before its copy, while the new computer is made and the
   * work saves: ADE's server (or the making here) takes the new computer
   * away, and the answer says whether it did. The copy may start first; the
   * move then goes on.
   */
  const cancelMoveBeforeCopy = async (record: JobRecord): Promise<CloudLaneJobSnapshot> => {
    const { jobId } = record.job;
    if (!cancelSettles.has(jobId)) {
      const answered = new Promise<boolean>((resolve) => cancelSettles.set(jobId, resolve));
      moveCancels.get(jobId)?.abort();
      markCloudLanePhase("cancel_move_wait");
      const cancelled = await Promise.race([answered, sleep(MOVE_CANCEL_WAIT_MS).then(() => null)]);
      if (cancelled === false) throw new Error(record.job.undoing ? MOVE_STOPPED_MESSAGE : `The copy already started, so the move can't be cancelled now. ${BRAND.NAME} finishes it.`);
    }
    return structuredClone(record.job);
  };

  /** Stops a job before the size changed: while it waits or saves, and a move until its copy starts. After that it runs to the end. */
  const cancelJob = async (args: { jobId: string }): Promise<CloudLaneJobSnapshot | null> => {
    const record = jobs.get(args?.jobId);
    if (!record) return null;
    if (record.job.undoing) throw new Error(MOVE_STOPPED_MESSAGE);
    if (record.job.kind === "move" && record.job.phase === "running" && moveCancels.has(record.job.jobId) && stageOf(record, "copy")?.status === "pending") {
      return await cancelMoveBeforeCopy(record);
    }
    const changing = record.job.stages.some((stage) => stage.id !== "save" && stage.status !== "pending");
    if (changing && record.job.phase !== "failed") throw new Error(`The size is already changing. ${BRAND.NAME} finishes it.`);
    record.job.phase = "cancelled";
    record.job.endedAt = nowIso();
    for (const stage of record.job.stages) {
      if (stage.status === "running") Object.assign(stage, { status: "skipped", endedAt: record.job.endedAt });
    }
    wakeWait(record.job.jobId);
    running.get(record.job.jobId)?.abort();
    publish(record);
    return structuredClone(record.job);
  };

  /**
   * Closes a job's card everywhere: a failure the person read (the lane stays
   * as the failed step left it, and the next change starts fresh), or a finish
   * already seen. Refused while the job still runs: Cancel stops it.
   */
  const dismissJob = async (args: { jobId: string }): Promise<CloudLaneJobSnapshot | null> => {
    const record = jobs.get(args?.jobId);
    if (!record) return null;
    if (cloudLaneJobIsLive(record.job)) throw new Error("This change is still running. Cancel it, or wait for it to finish.");
    if (!isDismissed(record.job)) {
      record.job.dismissedAt = nowIso();
      publish(record);
    }
    return structuredClone(record.job);
  };

  const listJobs = (): CloudLaneJobSnapshot[] => Array.from(jobs.values()).map((record) => structuredClone(record.job));

  /** Jobs from before a quit: live ones go on, finished ones stay a day. A move cut off mid-copy is failed for Retry. */
  const load = (): void => {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(deps.recordsDir);
    } catch (error) {
      // None yet is normal; anything else hides size changes still under way.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        logger.warn?.("cloud.lane_jobs_dir_read_failed", { error: getErrorMessage(error) });
      }
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const file = path.join(deps.recordsDir, entry);
      try {
        const record = JSON.parse(fs.readFileSync(file, "utf8")) as JobRecord;
        if (record?.v !== 1 || typeof record.job?.jobId !== "string") {
          fs.rmSync(file, { force: true });
          continue;
        }
        const ended = record.job.endedAt ? Date.parse(record.job.endedAt) : null;
        if (!cloudLaneJobIsLive(record.job) && ended != null && now() - ended > FINISHED_JOB_KEEP_MS) {
          fs.rmSync(file, { force: true });
          continue;
        }
        jobs.set(record.job.jobId, record);
        if (!cloudLaneJobIsLive(record.job)) {
          // An end the chat wasn't told of before the quit (restart clears an earlier retry exhaustion).
          if (record.request?.tellFailed) record.request.tellFailed = false;
          tellRequestingChat(record);
          continue;
        }
        const cutMove = record.job.kind === "move" && !record.serverMove
          && (stageOf(record, "computer")?.status === "running" || stageOf(record, "copy")?.status === "running");
        if (cutMove) {
          // The old computer stays as it was (its pause clears itself); the
          // half-made new one is the pending-create sweep's to delete.
          record.job.phase = "failed";
          record.job.error = `${BRAND.NAME} quit during the move. The old computer is as it was; Retry to move it again.`;
          const stage = stageOf(record, stageOf(record, "copy")?.status === "running" ? "copy" : "computer");
          if (stage) Object.assign(stage, { status: "failed", error: record.job.error, endedAt: nowIso() });
          resetRunningSave(record);
          persist(record);
          tellRequestingChat(record);
          continue;
        }
        void runJob(record, true);
      } catch (error) {
        logger.warn?.("cloud.lane_job_load_failed", { file, error: getErrorMessage(error) });
      }
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const wake of waitWakers.values()) wake();
    waitWakers.clear();
    // Not a Cancel: a move on ADE's server goes on, and the next start follows it again.
    for (const controller of running.values()) controller.abort(CLOUD_STOP_FOLLOWING);
    running.clear();
  };

  return { workState, deleteLane, freeLane, lanesWithoutComputer, forgetLaneWithoutComputer, archiveLane, deletedLanes, restoreDeletedLane, removeDeletedLane, changeTier, retryJob, promoteJobNow, cancelJob, dismissJob, listJobs, load, dispose };
}

export type CloudLaneLife = ReturnType<typeof createCloudLaneLife>;
